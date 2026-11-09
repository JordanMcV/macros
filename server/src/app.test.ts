import { describe, expect, it, vi } from "vitest";
import { unitDeps } from "../test/deps.ts";
import { testEnv } from "../test/env.ts";
import { createPublicApp } from "./app.ts";
import { DISABLED_PATHS } from "./auth/auth.ts";

const deps = unitDeps();
const publicApp = createPublicApp(deps);
const sameOrigin = { "sec-fetch-site": "same-origin", origin: testEnv.PUBLIC_ORIGIN };

describe("listener", () => {
  it("serves /healthz", async () => {
    expect((await publicApp.request("/healthz")).status).toBe(200);
  });

  it.each([
    "/api/admin/users",
    "/admin",
    "/readyz",
    "/metrics",
    "/list-sessions",
    "/delete-user",
    "/ok",
    "/passkey/list-user-passkeys",
  ])("public allowlist: %s is absent", async (path) => {
    for (const method of ["GET", "POST"]) {
      expect((await publicApp.request(path, { method, headers: sameOrigin })).status).toBe(404);
    }
  });

  it("public allowlist: the Health export claim is reachable, and nothing else under its prefix", async () => {
    const claim = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
    expect((await publicApp.request("/api/health-export/claim", claim)).status).toBe(401);
    for (const path of ["/api/health-export/claim/x", "/api/health-export/tokens", "/api/health-export"]) {
      expect((await publicApp.request(path, claim)).status).toBe(404);
    }
  });

  it("public allowlist: an allowlisted Better Auth path reaches Better Auth", async () => {
    const res = await publicApp.request("/.well-known/oauth-authorization-server");
    expect(res.status).not.toBe(404);
  });

  it("caps request bodies at 256 KB", async () => {
    const res = await publicApp.request("/api/foods", {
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
        client_ip: "198.51.100.9",
        status: 200,
      });
    } finally {
      spy.mockRestore();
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

describe("disabled Better Auth paths", () => {
  const cases = DISABLED_PATHS.map((path) => [registeredMethod(path), path] as const);
  const request = (method: string) => ({
    method,
    headers: { "content-type": "application/json", ...sameOrigin },
    body: method === "GET" ? undefined : "{}",
  });

  it.each(cases)("%s %s answers 404 with disabledPaths", async (method, path) => {
    expect((await publicApp.request(path, request(method))).status).toBe(404);
    expect((await publicApp.request(`${path}/`, request(method))).status).toBe(404);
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
    ["/api/links/start", "application/jsonp"],
    ["/api/links/verify", "text/plain"],
    ["/api/account/step-up", "application/x-www-form-urlencoded"],
  ])("%s refuses %s with 415", async (path, type) => {
    const res = await publicApp.request(path, {
      method: "POST",
      headers: { ...sameOrigin, "content-type": type },
      body: "{}",
    });
    expect(res.status).toBe(415);
  });
});
