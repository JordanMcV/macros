import { describe, expect, it, vi } from "vitest";
import { unitDeps } from "../test/deps.ts";
import { testEnv } from "../test/env.ts";
import { createAdminApp, createPublicApp } from "./app.ts";
import { DISABLED_PATHS } from "./auth/auth.ts";

const deps = unitDeps();
const publicApp = createPublicApp(deps);
const adminApp = createAdminApp(deps);
const sameOrigin = { "sec-fetch-site": "same-origin", origin: testEnv.PUBLIC_ORIGIN };

describe("listeners", () => {
  it("serves /healthz on both", async () => {
    expect((await publicApp.request("/healthz")).status).toBe(200);
    expect((await adminApp.request("/healthz")).status).toBe(200);
  });

  it.each([
    "/api/admin/users",
    "/readyz",
    "/metrics",
    "/list-sessions",
    "/delete-user",
    "/ok",
    "/passkey/list-user-passkeys",
  ])("public allowlist: %s is absent on the public listener", async (path) => {
    for (const method of ["GET", "POST"]) {
      expect((await publicApp.request(path, { method, headers: sameOrigin })).status).toBe(404);
    }
  });

  it("public allowlist: the Health export claim is on both listeners, and nothing else under its prefix", async () => {
    const claim = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
    expect((await publicApp.request("/api/health-export/claim", claim)).status).toBe(401);
    expect((await adminApp.request("/api/health-export/claim", claim)).status).toBe(401);
    for (const path of ["/api/health-export/claim/x", "/api/health-export/tokens", "/api/health-export"]) {
      expect((await publicApp.request(path, claim)).status).toBe(404);
    }
  });

  it("public allowlist: an allowlisted Better Auth path reaches Better Auth", async () => {
    const res = await publicApp.request("/.well-known/oauth-authorization-server");
    expect(res.status).not.toBe(404);
  });

  it("caps request bodies at 256 KB", async () => {
    const res = await adminApp.request("/api/anything", {
      method: "POST",
      headers: { ...sameOrigin, "content-type": "application/json" },
      body: "x".repeat(256 * 1024 + 1),
    });
    expect(res.status).toBe(413);
  });

  it("limits sign-in attempts per client IP", async () => {
    const app = createPublicApp(unitDeps());
    const attempt = () =>
      app.request(
        "/passkey/verify-authentication",
        { method: "POST", headers: sameOrigin },
        { incoming: { socket: { remoteAddress: "198.51.100.5" } } },
      );
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await attempt()).status);
    expect(statuses.slice(0, 20)).not.toContain(429);
    expect(statuses[20]).toBe(429);
  });
});

describe("ADMIN_ENABLED", () => {
  const offDeps = unitDeps({ ADMIN_ENABLED: "false" });
  const off = { admin: createAdminApp(offDeps), public: createPublicApp(offDeps) };
  const json = { ...sameOrigin, "content-type": "application/json" };
  const adminCalls = [
    ["GET", "/api/admin/users"],
    ["GET", "/api/admin/invites"],
    ["GET", "/api/admin/audit"],
    ["POST", "/api/admin/invites"],
    ["POST", "/api/admin/users/x/disable"],
    ["POST", "/api/admin/users/x/enable"],
    ["POST", "/api/admin/users/x/recovery-links"],
  ] as const;
  const call = (app: typeof adminApp, method: string, path: string) =>
    app.request(path, { method, headers: json, body: method === "GET" ? undefined : "{}" });

  it.each(adminCalls)("control: %s %s reaches the admin API when on", async (method, path) => {
    expect((await call(adminApp, method, path)).status).toBe(401);
  });

  it.each(adminCalls)("%s %s answers 404 on both listeners when off", async (method, path) => {
    expect((await call(off.admin, method, path)).status).toBe(404);
    expect((await call(off.public, method, path)).status).toBe(404);
  });

  it("keeps the rest of the admin listener when off", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await off.admin.request("/healthz")).status).toBe(200);
      expect((await off.admin.request("/readyz")).status).toBe(503);
      expect((await off.admin.request("/admin")).headers.get("content-type")).toMatch(/^text\/html/);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("observability", () => {
  it("returns a request id and logs one access line with it and the client IP", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => void logs.push(String(line)));
    try {
      const res = await publicApp.request(
        "/healthz",
        {},
        { incoming: { socket: { remoteAddress: "198.51.100.9" } } },
      );
      const requestId = res.headers.get("x-request-id");
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      const access = logs.map((line) => JSON.parse(line)).find((entry) => entry.message === "[Http] Request");
      expect(access).toMatchObject({
        request_id: requestId,
        listener: "public",
        client_ip: "198.51.100.9",
        status: 200,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("answers /readyz with 503 when the database is unreachable, on the admin listener only", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await adminApp.request("/readyz")).status).toBe(503);
      expect((await publicApp.request("/readyz")).status).toBe(404);
    } finally {
      errors.mockRestore();
    }
  });
});

// The registered method of each disabled endpoint, read from the auth instance itself.
function registeredMethod(path: string): string {
  const endpoints = Object.values(
    deps.auth.api as Record<string, { path?: string; options?: { method?: unknown } }>,
  );
  const method = endpoints.find((candidate) => candidate.path === path)?.options?.method;
  if (!method) throw new Error(`No endpoint registered at ${path}`);
  return Array.isArray(method) ? String(method[0]) : String(method);
}

describe("disabled Better Auth paths on the admin listener", () => {
  const enabledAdmin = createAdminApp(unitDeps({}, { disabledPaths: [] }));
  const cases = DISABLED_PATHS.map((path) => [registeredMethod(path), path] as const);
  const request = (method: string) => ({
    method,
    headers: { "content-type": "application/json", ...sameOrigin },
    body: method === "GET" ? undefined : "{}",
  });

  it.each(cases)("control: %s %s reaches its handler without disabledPaths", async (method, path) => {
    expect((await enabledAdmin.request(path, request(method))).status).not.toBe(404);
  });

  it.each(cases)("%s %s answers 404 with disabledPaths", async (method, path) => {
    expect((await adminApp.request(path, request(method))).status).toBe(404);
    expect((await adminApp.request(`${path}/`, request(method))).status).toBe(404);
  });
});

describe("edge order and JSON routes", () => {
  const big = "x".repeat(256 * 1024 + 1);

  it("refuses before buffering: a non-allowlisted or cross-site POST is 404 or 403, not 413", async () => {
    const json = { "content-type": "application/json" };
    expect(
      (
        await publicApp.request("/api/admin/users", {
          method: "POST",
          headers: { ...json, ...sameOrigin },
          body: big,
        })
      ).status,
    ).toBe(404);
    const crossSite = { ...json, "sec-fetch-site": "cross-site", origin: "https://evil.example" };
    expect(
      (await publicApp.request("/api/links/start", { method: "POST", headers: crossSite, body: big })).status,
    ).toBe(403);
  });

  it.each([
    ["public", "/api/links/start", "application/jsonp"],
    ["public", "/api/links/verify", "text/plain"],
    ["admin", "/api/admin/users/x/disable", "text/plain"],
    ["admin", "/api/account/step-up", "application/x-www-form-urlencoded"],
  ])("%s %s refuses %s with 415", async (listener, path, type) => {
    const app = listener === "public" ? publicApp : adminApp;
    const res = await app.request(path, {
      method: "POST",
      headers: { ...sameOrigin, "content-type": type },
      body: "{}",
    });
    expect(res.status).toBe(415);
  });
});
