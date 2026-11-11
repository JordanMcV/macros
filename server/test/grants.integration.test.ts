import { quickAdd } from "@macros/shared";
import { desc, eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_EXCHANGE_MS, setExchangeClock } from "../src/auth/exchange-clock.ts";
import type { GrantPause } from "../src/auth/grants.ts";
import { isGrantActive, revokeGrant } from "../src/auth/grants.ts";
import { jwks, verification } from "../src/db/auth-schema.ts";
import { auditEvents, oauthCodeReplays, oauthGrants, operations, userProfiles } from "../src/db/schema.ts";
import { log } from "../src/log.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testEnv } from "./env.ts";
import {
  type Authorization,
  authorize,
  CLAUDE,
  CLAUDE_CODE,
  exchangeCode,
  fixtureMetadataFetch,
  jwtClaims,
  MCP_RESOURCE,
  refresh,
  seedUser,
  tokenRequest,
} from "./flows.ts";
import { signRaw } from "./forge-jwt.ts";
import { callTool } from "./mcp-client.ts";
import { type Stack, startStack } from "./stack.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!testDatabaseKind)(`grant binding and the MCP gate (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let shortReuse: Stack;
  let raced: Stack;
  const barrier = pauseBarrier();

  beforeAll(async () => {
    database = await startTestDatabase();
    const metadata = fixtureMetadataFetch();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: metadata.fetch });
    shortReuse = await startStack(
      database.db,
      {},
      { fetchClientMetadataResource: metadata.fetch, refreshTokenReuseInterval: 1 },
    );
    raced = await startStack(
      database.db,
      {},
      { fetchClientMetadataResource: metadata.fetch, grantPause: barrier.pause },
    );
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await shortReuse?.close();
    await raced?.close();
    await database?.close();
  });

  // Each test gets its own user, because reuse detection revokes per (client, user).
  async function connectedUser(target = stack, scope?: string) {
    const browser = target.browser();
    const { userId, authenticator } = await seedUser(database.db);
    const grant = await authorize(browser, authenticator, { scope });
    const tokens = await exchangeCode(browser, grant);
    expect(tokens.status, JSON.stringify(tokens.body)).toBe(200);
    return {
      browser,
      authenticator,
      userId,
      grant,
      tokens: tokens.body,
      gid: jwtClaims(tokens.body.access_token).gid as string,
    };
  }

  const mcp = (accessToken: string) => callTool(stack.mcpUrl, accessToken);
  const revocationAudits = async (gid: string) =>
    (await database.db.select().from(auditEvents).where(eq(auditEvents.kind, "oauth.grant_revoked")))
      .filter((event) => event.meta.grant_id === gid)
      .map((event) => ({ reason: event.meta.reason, via: event.meta.via }));

  const grantRow = async (gid: string) =>
    (await database.db.select().from(oauthGrants).where(eq(oauthGrants.id, gid)))[0];
  const suspend = (userId: string, at: Date | null) =>
    database.db.update(userProfiles).set({ disabledAt: at }).where(eq(userProfiles.userId, userId));

  // A code approved before a revocation can still make a grant until it expires.
  it("issues authorization codes that expire after 60 seconds", async () => {
    const browser = stack.browser();
    const { authenticator } = await seedUser(database.db);
    await authorize(browser, authenticator);
    const [row] = await database.db
      .select()
      .from(verification)
      .where(like(verification.value, '%"type":"authorization_code"%'))
      .orderBy(desc(verification.createdAt))
      .limit(1);
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(60_000);
  });

  it("keeps one gid across two refreshes, and the gate accepts it", async () => {
    const { browser, tokens, gid } = await connectedUser();
    const first = await refresh(browser, tokens.refresh_token);
    const second = await refresh(browser, first.body.refresh_token);
    expect(jwtClaims(first.body.access_token).gid).toBe(gid);
    expect(jwtClaims(second.body.access_token).gid).toBe(gid);
    const res = await callTool(stack.mcpUrl, second.body.access_token, "quick_add", {
      idempotency_key: "grant-binding-0001",
      date: "2026-10-26",
      meal: "snacks",
      label: "Tea",
      energy_kcal: 20,
    });
    expect(res.status, String(res.error)).toBe(200);
    const { operation_id: operationId } = quickAdd.outputSchema.parse(res.result?.structuredContent);
    const [operation] = await database.db.select().from(operations).where(eq(operations.id, operationId));
    expect(operation?.grantId).toBe(gid);
  });

  it("answers 401 with a resource_metadata challenge when there is no token", async () => {
    const res = await fetch(stack.mcpUrl, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${MCP_RESOURCE.replace("/mcp", "")}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("revokes: old token 401, refresh invalid_grant, reconnect shows consent and gets a new gid", async () => {
    const { browser, authenticator, tokens, gid, userId } = await connectedUser();
    expect(await revokeGrant(database.db, gid, { reason: "user", actorId: userId })).toBe(true);
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await refresh(browser, tokens.refresh_token)).body.error).toBe("invalid_grant");
    const again = await authorize(browser, authenticator);
    expect(again.consentPage?.status).toBe(200);
    const fresh = await exchangeCode(browser, again);
    expect(jwtClaims(fresh.body.access_token).gid).not.toBe(gid);
    expect((await mcp(fresh.body.access_token)).status).toBe(200);
    expect((await mcp(tokens.access_token)).status).toBe(401);
  });

  it("revokes one of two connections and leaves the other", async () => {
    const { browser, authenticator, tokens, gid, userId } = await connectedUser();
    // Consent is never stored, so the second connection asks again.
    const other = await authorize(browser, authenticator);
    expect(other.consentPage?.status).toBe(200);
    const otherTokens = await exchangeCode(browser, other);
    await revokeGrant(database.db, gid, { reason: "user", actorId: userId });
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await mcp(otherTokens.body.access_token)).status).toBe(200);
  });

  it("suspends a user at the gate and at refresh, and restores on re-enable", async () => {
    const { browser, tokens, userId } = await connectedUser();
    await suspend(userId, new Date());
    expect((await mcp(tokens.access_token)).status).toBe(401);
    expect((await refresh(browser, tokens.refresh_token)).body.error).toBe("invalid_grant");
    await suspend(userId, null);
    expect((await mcp(tokens.access_token)).status).toBe(200);
  });

  it("replays inside the reuse window for an active grant", async () => {
    const { browser, tokens, gid } = await connectedUser();
    const first = await refresh(browser, tokens.refresh_token);
    const replay = await refresh(browser, tokens.refresh_token);
    expect(replay.body.refresh_token).toBe(first.body.refresh_token);
    expect((await grantRow(gid))?.revokedAt).toBeNull();
  });

  it("does not serve the cached reuse-window response to a suspended user", async () => {
    const { browser, tokens, userId } = await connectedUser();
    await refresh(browser, tokens.refresh_token);
    await suspend(userId, new Date());
    const res = await tokenRequest(browser, {
      grant_type: "refresh_token ",
      refresh_token: tokens.refresh_token,
      client_id: CLAUDE.clientId,
      resource: MCP_RESOURCE,
    });
    await suspend(userId, null);
    expect(res.body.error).toBe("invalid_grant");
  });

  it("revokes on refresh reuse after the window (trigger on delete)", async () => {
    const { browser, tokens, gid } = await connectedUser(shortReuse);
    const first = await refresh(browser, tokens.refresh_token);
    await sleep(2100);
    expect((await refresh(browser, tokens.refresh_token)).body.error).toBe("invalid_grant");
    expect((await grantRow(gid))?.revokedReason).toBe("DELETE");
    expect(await revocationAudits(gid)).toEqual([{ reason: "delete", via: "refresh_token_trigger" }]);
    expect((await mcp(first.body.access_token)).status).toBe(401);
  });

  it("revokes when the client calls /oauth2/revoke with the refresh token (trigger on update)", async () => {
    const { browser, tokens, gid } = await connectedUser();
    const res = await browser.fetch("/oauth2/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: tokens.refresh_token,
        token_type_hint: "refresh_token",
        client_id: CLAUDE.clientId,
      }).toString(),
    });
    expect(res.status).toBe(200);
    expect((await grantRow(gid))?.revokedReason).toBe("UPDATE");
    expect(await revocationAudits(gid)).toEqual([{ reason: "update", via: "refresh_token_trigger" }]);
    expect((await mcp(tokens.access_token)).status).toBe(401);
  });

  it.each(["refresh_token", ""])(
    "refuses a revoke of another client's refresh token (hint %j), so one app cannot disconnect another",
    async (hint) => {
      const claude = await connectedUser(shortReuse);
      const loopback = { clientId: CLAUDE_CODE, redirectUri: "http://127.0.0.1:41000/callback" };
      const code = await exchangeCode(
        claude.browser,
        await authorize(claude.browser, claude.authenticator, loopback),
      );
      expect(code.status, JSON.stringify(code.body)).toBe(200);
      // Rotate Claude's refresh token, so the first one is a revoked row: the path where Better Auth
      // invalidates the requesting client's tokens for the token's user.
      expect((await refresh(claude.browser, claude.tokens.refresh_token)).status).toBe(200);
      await sleep(1100);
      const res = await claude.browser.fetch("/oauth2/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: `Bearer ${claude.tokens.refresh_token}`,
          ...(hint ? { token_type_hint: hint } : {}),
          client_id: CLAUDE_CODE,
        }).toString(),
      });
      expect(res.status).toBe(400);
      const codeGid = jwtClaims(code.body.access_token).gid as string;
      expect((await grantRow(codeGid))?.revokedAt).toBeNull();
      expect((await refresh(claude.browser, code.body.refresh_token, CLAUDE_CODE)).status).toBe(200);
    },
  );

  it('revokes a JWT-only grant when its code is replayed, also as "authorization_code "', async () => {
    for (const grantType of ["authorization_code", " authorization_code "]) {
      const { browser, grant, tokens, gid } = await connectedUser(stack, "macros:read macros:write");
      expect(tokens.refresh_token).toBeUndefined();
      const replay = await tokenRequest(browser, {
        grant_type: grantType,
        code: grant.code,
        code_verifier: grant.verifier,
        client_id: grant.clientId,
        redirect_uri: grant.redirectUri,
      });
      expect(replay.body.error).toBe("invalid_grant");
      expect((await grantRow(gid))?.revokedReason).toBe("code_replay");
      expect((await mcp(tokens.access_token)).status).toBe(401);
    }
  });

  it("prunes tombstones older than an hour when it records a new one", async () => {
    const old = {
      authorizationCodeId: `old-${crypto.randomUUID()}`,
      createdAt: new Date(Date.now() - 2 * 3600_000),
    };
    const fresh = {
      authorizationCodeId: `fresh-${crypto.randomUUID()}`,
      createdAt: new Date(Date.now() - 30 * 60_000),
    };
    await database.db.insert(oauthCodeReplays).values([old, fresh]);
    const res = await tokenRequest(stack.browser(), {
      grant_type: "authorization_code",
      code: `invented-${crypto.randomUUID()}`,
      code_verifier: "x".repeat(43),
      client_id: CLAUDE.clientId,
      redirect_uri: CLAUDE.redirectUri,
    });
    expect(res.body.error).toBe("invalid_grant");
    const ids = (await database.db.select().from(oauthCodeReplays)).map((row) => row.authorizationCodeId);
    expect(ids).not.toContain(old.authorizationCodeId);
    expect(ids).toContain(fresh.authorizationCodeId);
  });

  it("audits a code replay once, whether the trigger or the replay hook revokes the grant", async () => {
    const withRefresh = await connectedUser();
    expect((await exchangeCode(withRefresh.browser, withRefresh.grant)).body.error).toBe("invalid_grant");
    expect(await revocationAudits(withRefresh.gid)).toEqual([
      { reason: "delete", via: "refresh_token_trigger" },
    ]);

    const jwtOnly = await connectedUser(stack, "macros:read macros:write");
    expect((await exchangeCode(jwtOnly.browser, jwtOnly.grant)).body.error).toBe("invalid_grant");
    expect(await revocationAudits(jwtOnly.gid)).toEqual([{ reason: "code_replay", via: undefined }]);
  });

  describe("code replay racing the first exchange", () => {
    async function pendingExchange(point: Parameters<GrantPause>[0]) {
      const browser = raced.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const grant = await authorize(browser, authenticator);
      const gate = barrier.arm(point);
      const first = exchangeCode(browser, grant);
      await gate.reached;
      expect((await exchangeCode(browser, grant)).body.error).toBe("invalid_grant");
      gate.release();
      return { browser, userId, result: await first };
    }

    it("replay finishes before the first exchange inserts its grant: the first exchange fails", async () => {
      const { userId, result } = await pendingExchange("before-insert");
      expect(result.body).toMatchObject({ error: "invalid_grant" });
      const rows = await database.db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.revokedReason).toBe("code_replay");
      expect(await revocationAudits(rows[0]?.id ?? "")).toEqual([{ reason: "code_replay", via: undefined }]);
    });

    it("replay runs after the first exchange checked for a tombstone: its tokens die anyway", async () => {
      const { browser, result } = await pendingExchange("after-check");
      expect(result.status).toBe(200);
      expect((await mcp(result.body.access_token)).status).toBe(401);
      expect((await refresh(browser, result.body.refresh_token)).body.error).toBe("invalid_grant");
    });
  });

  // Real lock contention needs real Postgres; PGlite serializes every connection. The barrier starts
  // the three requests together but cannot force their locks to interleave, so this is a smoke test
  // for deadlocks, not a proof of the lock order. A 500 from the refresh, when Better Auth's own
  // unordered family delete is the deadlock victim, is accepted (grants.ts, lockRows): the token is
  // not rotated, so the client's retry succeeds. The test allows that one 500 and checks the retry.
  it.skipIf(testDatabaseKind !== "postgres")(
    "revokes concurrently from the app and from Better Auth without deadlocking",
    async () => {
      for (let round = 0; round < 10; round++) {
        const { browser, tokens, gid, userId } = await connectedUser();
        // Two rotations leave three refresh rows for the revocations to lock.
        let refreshToken = tokens.refresh_token;
        for (let rotation = 0; rotation < 2; rotation++) {
          const rotated = await refresh(browser, refreshToken);
          expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
          refreshToken = rotated.body.refresh_token;
        }
        let go: () => void = () => {};
        const start = new Promise<void>((resolve) => (go = resolve));
        const pending = Promise.all([
          start.then(() => revokeGrant(database.db, gid, { reason: "user", actorId: userId })),
          start.then(() =>
            browser.fetch("/oauth2/revoke", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                token: refreshToken,
                token_type_hint: "refresh_token",
                client_id: CLAUDE.clientId,
              }).toString(),
            }),
          ),
          start.then(() => refresh(browser, refreshToken)),
        ]);
        const errors = vi.spyOn(log, "error");
        go();
        const [revoked, revocation, first] = await pending.finally(() => errors.mockRestore());
        expect(typeof revoked).toBe("boolean");
        // 200, or 400 when a racing call got there first: the refresh marked the token revoked as it
        // rotated it, or revokeGrant deleted it. Answering 400 for a revoked or unknown token is
        // upstream Better Auth behaviour, against RFC 7009 section 2.2, which asks for 200.
        const revocationBody = await revocation.text();
        if (revocation.status !== 200) {
          expect(revocation.status, revocationBody).toBe(400);
          expect(JSON.parse(revocationBody)).toMatchObject({
            error: "invalid_request",
            error_description: expect.stringMatching(/^(refresh token revoked|token not found)$/),
          });
        }
        // The accepted case only: Better Auth's refresh was the deadlock victim (40P01). The same
        // token, retried, must then get a normal answer. Any other 500 fails.
        if (first.status === 500) {
          const tokenErrors = errors.mock.calls
            .map(([, fields]) => fields as { path?: string; error_code?: string } | undefined)
            .filter((fields) => fields?.path === "/oauth2/token");
          expect(tokenErrors.map((fields) => fields?.error_code)).toEqual(["40P01"]);
        }
        const refreshed = first.status === 500 ? await refresh(browser, refreshToken) : first;
        if (refreshed.status !== 200) {
          expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(400);
          expect(refreshed.body.error).toBe("invalid_grant");
        }
        expect((await grantRow(gid))?.revokedAt).toBeInstanceOf(Date);
        // Afterwards no refresh token of this round works: the one presented, nor one the race issued.
        const leftovers = [refreshToken, ...(refreshed.status === 200 ? [refreshed.body.refresh_token] : [])];
        for (const token of leftovers) {
          const after = await refresh(browser, token);
          expect(after.status, JSON.stringify(after.body)).toBe(400);
          expect(after.body.error).toBe("invalid_grant");
        }
      }
    },
    120_000,
  );

  describe("a token response that never reaches the client", () => {
    const rawExchange = (browser: ReturnType<Stack["browser"]>, grant: Authorization, signal?: AbortSignal) =>
      browser.fetch("/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: grant.code,
          code_verifier: grant.verifier,
          client_id: grant.clientId,
          redirect_uri: grant.redirectUri,
          resource: MCP_RESOURCE,
        }).toString(),
        signal,
      });
    const grantsOf = (userId: string) =>
      database.db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId));

    it("revokes the grant when the client aborts the request after the grant was made", async () => {
      const browser = raced.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const grant = await authorize(browser, authenticator);
      const aborter = new AbortController();
      const gate = barrier.arm("after-claims");
      const pending = rawExchange(browser, grant, aborter.signal);
      await gate.reached;
      aborter.abort();
      gate.release();
      await pending.catch(() => undefined);
      expect((await grantsOf(userId)).map((row) => row.revokedReason)).toEqual(["exchange_aborted"]);
    });

    it("revokes the grant when the client drops a real connection after the grant was made", async () => {
      const browser = raced.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const grant = await authorize(browser, authenticator);
      const aborter = new AbortController();
      const gate = barrier.arm("after-claims");
      const pending = fetch(raced.mcpUrl.replace(/\/mcp$/, "/oauth2/token"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: grant.code,
          code_verifier: grant.verifier,
          client_id: grant.clientId,
          redirect_uri: grant.redirectUri,
          resource: MCP_RESOURCE,
        }).toString(),
        signal: aborter.signal,
      }).catch(() => undefined);
      await gate.reached;
      aborter.abort();
      await pending;
      gate.release();
      await expect
        .poll(async () => (await grantsOf(userId)).map((row) => row.revokedReason), { timeout: 5000 })
        .toEqual(["exchange_aborted"]);
    });

    it("revokes the grant when the response body is cancelled before delivery", async () => {
      const browser = stack.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const res = await rawExchange(browser, await authorize(browser, authenticator));
      expect(res.status).toBe(200);
      await res.body?.cancel();
      expect((await grantsOf(userId)).map((row) => row.revokedReason)).toEqual(["exchange_aborted"]);
    });

    it("keeps the grant when the body is read to the end, even if the request aborts afterwards", async () => {
      const browser = stack.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const aborter = new AbortController();
      const res = await rawExchange(browser, await authorize(browser, authenticator), aborter.signal);
      expect((await res.json()).access_token).toBeTruthy();
      aborter.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await grantsOf(userId)).map((row) => row.revokedReason)).toEqual([null]);
    });

    it("revokes once when the body is cancelled and the request then aborts", async () => {
      const browser = stack.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const aborter = new AbortController();
      const res = await rawExchange(browser, await authorize(browser, authenticator), aborter.signal);
      const transaction = vi.spyOn(database.db, "transaction");
      try {
        await res.body?.cancel();
        aborter.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(transaction).toHaveBeenCalledTimes(1);
      } finally {
        transaction.mockRestore();
      }
      const [grant] = await grantsOf(userId);
      expect(grant?.revokedReason).toBe("exchange_aborted");
      expect(await revocationAudits(grant?.id ?? "")).toEqual([
        { reason: "exchange_aborted", via: undefined },
      ]);
    });
  });

  it("revokes the grant when the token response fails after the claims (undecryptable signing key)", async () => {
    await connectedUser();
    const browser = stack.browser();
    const { userId, authenticator } = await seedUser(database.db);
    const grant = await authorize(browser, authenticator);
    const keys = await database.db.select().from(jwks);
    await database.db.update(jwks).set({ privateKey: JSON.stringify("undecryptable") });
    let result: Awaited<ReturnType<typeof exchangeCode>>;
    try {
      result = await exchangeCode(browser, grant);
    } finally {
      for (const key of keys) {
        await database.db.update(jwks).set({ privateKey: key.privateKey }).where(eq(jwks.id, key.id));
      }
    }
    expect(result.status).toBe(500);
    const rows = await database.db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId));
    expect(rows.map((row) => row.revokedReason)).toEqual(["exchange_failed"]);
    expect(await isGrantActive(database.db, rows[0]?.id, userId, CLAUDE.clientId)).toBe(false);
    expect(await revocationAudits(rows[0]?.id ?? "")).toEqual([
      { reason: "exchange_failed", via: undefined },
    ]);
  });

  describe("the five-minute exchange limit", () => {
    afterEach(() => setExchangeClock(() => Date.now()));

    async function slowExchange(point: Parameters<GrantPause>[0]) {
      const browser = raced.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const grant = await authorize(browser, authenticator);
      const gate = barrier.arm(point);
      const pending = exchangeCode(browser, grant);
      await gate.reached;
      setExchangeClock(() => Date.now() + MAX_EXCHANGE_MS + 60_000);
      gate.release();
      const result = await pending;
      const rows = await database.db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId));
      return { result, rows };
    }

    it("refuses at the end of the claims extension and revokes the grant it made", async () => {
      const { result, rows } = await slowExchange("after-check");
      expect(result.body.error).toBe("invalid_grant");
      expect(rows.map((row) => row.revokedReason)).toEqual(["exchange_timeout"]);
    });

    it("revokes the grant at the request boundary when the limit passes after the claims checks", async () => {
      const { result, rows } = await slowExchange("after-claims");
      expect(result.status).toBe(200);
      expect(rows.map((row) => row.revokedReason)).toEqual(["exchange_timeout"]);
      setExchangeClock(() => Date.now());
      expect((await mcp(result.body.access_token)).status).toBe(401);
    });
  });

  it("refuses repeated token parameters with invalid_request", async () => {
    const { browser, tokens } = await connectedUser();
    const base = `client_id=${encodeURIComponent(CLAUDE.clientId)}&refresh_token=${encodeURIComponent(tokens.refresh_token)}`;
    for (const body of [
      `${base}&grant_type=refresh_token&grant_type=refresh_token`,
      `${base}&grant_type=refresh_token&refresh_token=x`,
    ]) {
      expect((await tokenRequest(browser, body)).body.error).toBe("invalid_request");
    }
  });

  describe("gate checks on signed tokens", () => {
    it("accepts a re-signed copy of a live token (control)", async () => {
      const { tokens } = await connectedUser();
      const resigned = await signRaw(database.db, testEnv.BETTER_AUTH_SECRET, jwtClaims(tokens.access_token));
      expect((await mcp(resigned)).status).toBe(200);
    });

    it.each(["exp", "iat", "sub", "gid"])("refuses a validly signed token without %s", async (claim) => {
      const { tokens } = await connectedUser();
      const { [claim]: _removed, ...claims } = jwtClaims(tokens.access_token);
      const res = await mcp(await signRaw(database.db, testEnv.BETTER_AUTH_SECRET, claims));
      expect(res.status).toBe(401);
    });

    it("refuses a token whose azp is not the grant's client", async () => {
      const { tokens } = await connectedUser();
      const claims = { ...jwtClaims(tokens.access_token), azp: "https://chatgpt.com/oauth/client.json" };
      expect((await mcp(await signRaw(database.db, testEnv.BETTER_AUTH_SECRET, claims))).status).toBe(401);
    });
  });

  it("limits MCP calls per grant", async () => {
    const { tokens } = await connectedUser();
    const post = () =>
      fetch(stack.mcpUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "{}",
      });
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await post()).status);
    expect(statuses.slice(0, 60)).not.toContain(429);
    expect(statuses[60]).toBe(429);
  });
});

// Holds one exchange at a named point in the claims extension until the test releases it.
function pauseBarrier() {
  let armed: { point: string; reached: () => void; release: Promise<void> } | undefined;
  const pause: GrantPause = async (point) => {
    if (armed?.point !== point) return;
    const current = armed;
    armed = undefined;
    current.reached();
    await current.release;
  };
  return {
    pause,
    arm(point: Parameters<GrantPause>[0]) {
      let reached: () => void = () => {};
      let release: () => void = () => {};
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      const releasePromise = new Promise<void>((resolve) => (release = resolve));
      armed = { point, reached, release: releasePromise };
      return { reached: reachedPromise, release };
    },
  };
}
