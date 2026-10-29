import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/app.ts";
import { DISABLED_PATHS } from "../src/auth/auth.ts";
import { accountLinks, oauthGrants, passkey, session, verification } from "../src/db/schema.ts";
import { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { depsFor } from "./deps.ts";
import { testEnv } from "./env.ts";
import {
  authorize,
  exchangeCode,
  fixtureMetadataFetch,
  jwtClaims,
  redeemLink,
  seedUser,
  signIn,
  stepUp,
  tokenRequest,
} from "./flows.ts";
import { callTool } from "./mcp-client.ts";
import { type Stack, startStack } from "./stack.ts";

// Plan step 1.12: the bypass catalogue at API level. Each test names the control it attacks. The
// Funnel leg (a forged header sent through Tailscale) runs at deploy time, step 1.14.
describe.skipIf(!testDatabaseKind)(`bypass tests (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  const metadata = fixtureMetadataFetch();

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: metadata.fetch });
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  async function adminSession() {
    const { userId, authenticator } = await seedUser(database.db, { role: "admin" });
    const browser = stack.admin();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return { userId, authenticator, browser };
  }

  describe("disabled Better Auth paths answer 404 on both listeners", () => {
    const methodOf = (path: string) => {
      const endpoints = Object.values(
        stack.deps.auth.api as Record<string, { path?: string; options?: { method?: unknown } }>,
      );
      const method = endpoints.find((endpoint) => endpoint.path === path)?.options?.method;
      return Array.isArray(method) ? String(method[0]) : String(method);
    };

    it.each(DISABLED_PATHS)("%s", async (path) => {
      const { browser: admin } = await adminSession();
      const method = methodOf(path);
      const init = {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      };
      const control = new TestBrowser(
        createAdminApp(depsFor(database.db, {}, { disabledPaths: [] })),
        testEnv.ADMIN_ORIGIN,
      );
      for (const [name, value] of admin.cookies) control.cookies.set(name, value);
      expect((await control.fetch(path, init)).status, "control reaches the handler").not.toBe(404);
      expect((await admin.fetch(path, init)).status).toBe(404);
      const publicBrowser = stack.browser();
      for (const [name, value] of admin.cookies) publicBrowser.cookies.set(name, value);
      expect((await publicBrowser.fetch(path, init)).status).toBe(404);
    });
  });

  describe("admin routes are absent on the public listener", () => {
    it("every /api/admin route answers 404 on public, even with an admin session", async () => {
      const { browser: admin } = await adminSession();
      const routes = stack.adminApp.routes.filter(
        (route) => route.path.startsWith("/api/admin/") && route.method !== "ALL",
      );
      expect(routes.length).toBeGreaterThan(4);
      const publicBrowser = stack.browser();
      for (const [name, value] of admin.cookies) publicBrowser.cookies.set(name, value);
      for (const route of routes) {
        const path = route.path.replace(":id", crypto.randomUUID());
        const init =
          route.method === "GET"
            ? {}
            : { method: route.method, headers: { "content-type": "application/json" }, body: "{}" };
        expect((await publicBrowser.fetch(path, init)).status, `${route.method} ${path}`).toBe(404);
      }
      for (const path of ["/readyz", "/metrics", "/list-sessions", "/admin"]) {
        expect((await publicBrowser.fetch(path)).status, path).toBe(404);
      }
    });
  });

  describe("reused and expired codes fail", () => {
    it("a reused OAuth authorization code is refused and kills its grant", async () => {
      const browser = stack.browser();
      const { authenticator } = await seedUser(database.db);
      const grant = await authorize(browser, authenticator);
      const tokens = await exchangeCode(browser, grant);
      expect((await exchangeCode(browser, grant)).body.error).toBe("invalid_grant");
      expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(401);
    });

    it("an expired OAuth authorization code is refused", async () => {
      const browser = stack.browser();
      const { authenticator } = await seedUser(database.db);
      const grant = await authorize(browser, authenticator);
      // Better Auth stores the code as the SHA-256 (base64url) of its value.
      const identifier = createHash("sha256").update(grant.code).digest("base64url");
      const updated = await database.db
        .update(verification)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(verification.identifier, identifier))
        .returning();
      expect(updated).toHaveLength(1);
      expect((await exchangeCode(browser, grant)).body.error).toBe("invalid_grant");
    });

    it("a reused or expired account link is refused", async () => {
      const { browser: admin } = await adminSession();
      const used = await admin.json("/api/admin/invites", { name: "Once" });
      expect((await redeemLink(stack.browser(), used.body.url)).status).toBe(200);
      expect((await redeemLink(stack.browser(), used.body.url)).status).toBe(404);
      const stale = await admin.json("/api/admin/invites", { name: "Stale" });
      await database.db
        .update(accountLinks)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(accountLinks.inviteeName, "Stale"));
      expect((await redeemLink(stack.browser(), stale.body.url)).status).toBe(404);
    });

    it("a refresh token reused after the grant is revoked is refused", async () => {
      const browser = stack.browser();
      const { authenticator } = await seedUser(database.db);
      const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
      const gid = jwtClaims(tokens.body.access_token).gid;
      await database.db
        .update(oauthGrants)
        .set({ revokedAt: new Date(), revokedReason: "test" })
        .where(eq(oauthGrants.id, gid));
      const res = await tokenRequest(browser, {
        grant_type: "refresh_token",
        refresh_token: tokens.body.refresh_token,
        client_id: tokens.body.client_id ?? "https://claude.ai/oauth/mcp-oauth-client-metadata",
        resource: `${testEnv.PUBLIC_ORIGIN}/mcp`,
      });
      expect(res.body.error).toBe("invalid_grant");
    });
  });

  describe("step-up is enforced", () => {
    it.each([
      ["/api/account/device-links", "device_link.create"],
      ["/api/account/passkeys/:id/remove", "passkey.remove"],
      ["/api/account/grants/:id/revoke", "grant.revoke"],
    ])("%s refuses without, and with a step-up for another action", async (route, action) => {
      const { userId, authenticator } = await seedUser(database.db);
      const browser = stack.browser();
      expect((await signIn(browser, authenticator)).status).toBe(200);
      const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
      const [key] = await database.db.select().from(passkey).where(eq(passkey.userId, userId));
      const target = action === "passkey.remove" ? key?.id : jwtClaims(tokens.body.access_token).gid;
      const path = route.replace(":id", String(target));
      expect((await browser.json(path, {})).body.error).toBe("step_up_required");
      const wrong = await stepUp(
        browser,
        authenticator,
        action === "grant.revoke" ? "device_link.create" : "grant.revoke",
        target,
      );
      expect((await browser.json(path, { step_up: wrong })).status).toBe(403);
    });
  });

  describe("forged forwarding headers are ignored", () => {
    const forged = {
      "x-forwarded-for": "203.0.113.66",
      "x-real-ip": "203.0.113.66",
      "cf-connecting-ip": "203.0.113.66",
      "x-macros-client-ip": "203.0.113.66",
    };

    async function signInOverHttp(base: string, headers: Record<string, string>) {
      const { userId, authenticator } = await seedUser(database.db);
      const common = { origin: testEnv.PUBLIC_ORIGIN, "sec-fetch-site": "same-origin", ...headers };
      const optionsRes = await fetch(`${base}/passkey/generate-authenticate-options`, { headers: common });
      const cookie = optionsRes.headers
        .getSetCookie()
        .map((line) => line.split(";")[0])
        .join("; ");
      const verify = await fetch(`${base}/passkey/verify-authentication`, {
        method: "POST",
        headers: { ...common, cookie, "content-type": "application/json" },
        body: JSON.stringify({ response: authenticator.get(await optionsRes.json()) }),
      });
      expect(verify.status).toBe(200);
      const [row] = await database.db.select().from(session).where(eq(session.userId, userId));
      return row?.ipAddress;
    }

    const accessLines = (logs: string[]) =>
      logs.map((line) => JSON.parse(line)).filter((entry) => entry.message === "[Http] Request");

    it("from an untrusted peer: logs and Better Auth record the socket peer", async () => {
      // As in option A: the trusted peer is the sidecar's address, not this loopback client.
      const direct = await startStack(
        database.db,
        { TRUSTED_PROXY_IP: "10.213.7.2" },
        { fetchClientMetadataResource: metadata.fetch },
      );
      const logs: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line) => void logs.push(String(line)));
      try {
        const base = direct.mcpUrl.replace("/mcp", "");
        expect(await signInOverHttp(base, forged)).toBe("127.0.0.1");
        expect(accessLines(logs).length).toBeGreaterThan(0);
        expect(accessLines(logs).every((entry) => entry.client_ip === "127.0.0.1")).toBe(true);
      } finally {
        spy.mockRestore();
        await direct.close();
      }
    });

    it("from the trusted proxy peer: the proxy's X-Forwarded-For is used, and nothing else", async () => {
      const proxied = await startStack(
        database.db,
        { TRUSTED_PROXY_IP: "127.0.0.1" },
        { fetchClientMetadataResource: metadata.fetch },
      );
      const logs: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line) => void logs.push(String(line)));
      try {
        const base = proxied.mcpUrl.replace("/mcp", "");
        const ip = await signInOverHttp(base, { ...forged, "x-forwarded-for": "198.51.100.1, 192.0.2.44" });
        expect(ip).toBe("192.0.2.44");
        expect(accessLines(logs).every((entry) => entry.client_ip === "192.0.2.44")).toBe(true);
      } finally {
        spy.mockRestore();
        await proxied.close();
      }
    });
  });

  // Tailscale Serve (phase P2) adds identity headers for tailnet users; Funnel does not. The app must
  // not read them: passkeys and sessions are the only identity.
  describe("Tailscale Serve identity headers grant nothing", () => {
    // One sentinel per header, so a leak of any single header shows up.
    const serveIdentity = {
      "tailscale-user-login": "sentinel-login-4e1d@example.com",
      "tailscale-user-name": "sentinel-name-9b27",
      "tailscale-user-profile-pic": "https://example.com/sentinel-pic-c3f0.png",
      "tailscale-headers-info": "https://example.com/sentinel-info-58aa",
      "tailscale-app-capabilities": JSON.stringify({
        "example.com/cap/sentinel-cap-0d6e": [{ role: "admin" }],
      }),
    };
    const sentinels = [
      "sentinel-login-4e1d",
      "sentinel-name-9b27",
      "sentinel-pic-c3f0",
      "sentinel-info-58aa",
      "sentinel-cap-0d6e",
    ];

    // Every console sink the logger and libraries write to.
    async function captured(run: () => Promise<string[]>) {
      const lines: string[] = [];
      const spies = (["log", "info", "warn", "error"] as const).map((method) =>
        vi
          .spyOn(console, method)
          .mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" "))),
      );
      try {
        const bodies = await run();
        return { lines, bodies };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }
    const expectNoSentinel = (text: string, where: string) => {
      for (const sentinel of sentinels) expect(text, `${sentinel} in ${where}`).not.toContain(sentinel);
    };

    it("anonymous, member, successful, and refused requests on both listeners", async () => {
      const { authenticator } = await seedUser(database.db);
      const member = stack.admin();
      expect((await signIn(member, authenticator)).status).toBe(200);

      const { lines, bodies } = await captured(async () => {
        const bodies: string[] = [];
        const check = async (res: Response, status: number, label: string) => {
          const body = await res.text();
          expect(res.status, `${label}: ${body}`).toBe(status);
          bodies.push(body);
        };
        // Anonymous: refused on both listeners.
        for (const [app, path] of [
          [stack.publicApp, "/api/account"],
          [stack.adminApp, "/api/account"],
          [stack.adminApp, "/api/admin/users"],
        ] as const) {
          await check(await app.request(path, { headers: serveIdentity }), 401, `anonymous ${path}`);
        }
        // Member: a successful read shows the member's own identity, not the header's.
        const account = await member.fetch("/api/account", { headers: serveIdentity });
        await check(account, 200, "member /api/account");
        // Member: refused on an admin route, and on a cross-site write (which logs a warning).
        await check(
          await member.fetch("/api/admin/users", { headers: serveIdentity }),
          403,
          "member admin route",
        );
        await check(
          await stack.adminApp.request("/api/account/step-up", {
            method: "POST",
            headers: {
              ...serveIdentity,
              "content-type": "application/json",
              "sec-fetch-site": "cross-site",
              origin: "https://evil.example",
            },
            body: "{}",
          }),
          403,
          "cross-site write",
        );
        return bodies;
      });

      expect(JSON.parse(bodies[3] ?? "{}")).toMatchObject({ display_name: "Sam", role: "member" });
      expect(lines.length).toBeGreaterThan(0);
      expectNoSentinel(lines.join("\n"), "the logs");
      expectNoSentinel(bodies.join("\n"), "a response body");
    });
  });

  describe("cross-site browser requests are refused", () => {
    it.each([
      "/api/links/start",
      "/api/account/step-up",
      "/oauth2/consent",
      "/passkey/verify-authentication",
      "/sign-out",
    ])("POST %s from another site", async (path) => {
      const res = await stack.publicApp.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
          origin: "https://evil.example",
        },
        body: "{}",
      });
      expect(res.status).toBe(403);
    });
  });
});
