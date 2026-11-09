import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  clientIp,
  concurrencyLimit,
  type EdgeEnv,
  fetchMetadataGuard,
  normalizePath,
  rateLimit,
  requireJson,
  resolveClientIp,
  routeAllowlist,
} from "./edge.ts";

const proxy = "10.213.7.2";
const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

describe("resolveClientIp", () => {
  it("uses the last X-Forwarded-For entry when the peer is the trusted proxy", () => {
    expect(resolveClientIp(proxy, "1.2.3.4, 203.0.113.9", proxy)).toBe("203.0.113.9");
  });

  it("ignores X-Forwarded-For from any other peer", () => {
    expect(resolveClientIp("10.213.7.9", "203.0.113.9", proxy)).toBe("10.213.7.9");
  });

  it("falls back to the peer when the header is missing or not an IP", () => {
    expect(resolveClientIp(proxy, undefined, proxy)).toBe(proxy);
    expect(resolveClientIp(proxy, "nonsense", proxy)).toBe(proxy);
  });
});

describe("clientIp middleware", () => {
  const app = new Hono<EdgeEnv>();
  app.use(clientIp(proxy));
  app.get("/", (c) => c.json({ ip: c.get("clientIp") }));

  it("trusts the header from an IPv4-mapped trusted peer", async () => {
    const res = await app.request(
      "/",
      { headers: { "x-forwarded-for": "198.51.100.7" } },
      socket(`::ffff:${proxy}`),
    );
    expect(await res.json()).toEqual({ ip: "198.51.100.7" });
  });

  it("ignores forged forwarding headers from an untrusted peer", async () => {
    const headers = { "x-forwarded-for": "1.1.1.1", "cf-connecting-ip": "1.1.1.1", "x-real-ip": "1.1.1.1" };
    const res = await app.request("/", { headers }, socket("198.51.100.20"));
    expect(await res.json()).toEqual({ ip: "198.51.100.20" });
  });
});

describe("fetchMetadataGuard", () => {
  const publicOrigin = "https://macros.test";
  const adminOrigin = "https://macros.test:8443";
  const origins = [publicOrigin, adminOrigin];
  const app = new Hono();
  app.use(fetchMetadataGuard(origins));
  app.all("*", (c) => c.text("ok"));
  const post = (path: string, headers: Record<string, string>) =>
    app.request(path, { method: "POST", headers });

  it.each([
    ["cross-site", { "sec-fetch-site": "cross-site", origin: publicOrigin }],
    ["same-site", { "sec-fetch-site": "same-site" }],
    ["a foreign Origin", { origin: "https://evil.example" }],
    ["no headers", {}],
  ])("refuses a POST with %s", async (_label, headers) => {
    expect((await post("/api/links/start", headers)).status).toBe(403);
  });

  it.each([
    ["same-origin", { "sec-fetch-site": "same-origin" }],
    ["none", { "sec-fetch-site": "none" }],
    ["our Origin", { origin: adminOrigin }],
  ])("accepts a POST with %s", async (_label, headers) => {
    expect((await post("/api/links/start", headers)).status).toBe(200);
  });

  it("guards the GET that writes a passkey challenge", async () => {
    const res = await app.request("/passkey/generate-authenticate-options", {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(403);
  });

  it.each([
    "/oauth2/token",
    "/oauth2/revoke",
    "/mcp",
    "/api/health-export/claim",
    "/api/health-export/claim/",
  ])("leaves %s to its own authentication", async (path) => {
    expect((await post(path, { "sec-fetch-site": "cross-site" })).status).toBe(200);
    expect((await post(path, {})).status).toBe(200);
  });

  it.each([
    "/api/health-export/claim/x",
    "/api/health-export/claims",
    "/api/health-export",
    "/api/account/health-tokens",
    "/api/diary/days/2026-10-01/health-resend",
  ])("keeps the Health export exemption to the claim route: %s", async (path) => {
    expect((await post(path, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(path, {})).status).toBe(403);
  });
});

describe("requireJson", () => {
  const app = new Hono();
  app.post("/", requireJson, (c) => c.text("ok"));

  it("answers 415 to anything but application/json", async () => {
    expect(
      (await app.request("/", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }))
        .status,
    ).toBe(415);
    const json = {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "{}",
    };
    expect((await app.request("/", json)).status).toBe(200);
  });
});

describe("concurrencyLimit", () => {
  it("answers 503 above the cap and recovers when requests finish", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const app = new Hono();
    app.use(concurrencyLimit(1));
    app.get("/slow", async (c) => {
      await held;
      return c.text("ok");
    });
    app.get("/fast", (c) => c.text("ok"));
    const slow = app.request("/slow");
    expect((await app.request("/fast")).status).toBe(503);
    release();
    expect((await slow).status).toBe(200);
    expect((await app.request("/fast")).status).toBe(200);
  });
});

describe("rateLimit", () => {
  it("counts per rule and client IP, and resets after the window", async () => {
    let now = 0;
    const app = new Hono<EdgeEnv>();
    app.use(clientIp(proxy));
    app.use(
      rateLimit(
        [{ name: "test", limit: 2, windowMs: 1000, matches: (method) => method === "POST" }],
        () => now,
      ),
    );
    app.all("*", (c) => c.text("ok"));
    const from = (ip: string) => app.request("/", { method: "POST" }, socket(ip));

    expect((await from("198.51.100.1")).status).toBe(200);
    expect((await from("198.51.100.1")).status).toBe(200);
    const limited = await from("198.51.100.1");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect((await from("198.51.100.2")).status).toBe(200);
    expect((await app.request("/", {}, socket("198.51.100.1"))).status).toBe(200);
    now = 1000;
    expect((await from("198.51.100.1")).status).toBe(200);
  });
});

describe("paths with slash runs", () => {
  it("drops trailing slashes in linear time", () => {
    expect(normalizePath("/diary///")).toBe("/diary");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("///")).toBe("/");
    const run = `/.well-known/${"/".repeat(200_000)}x`;
    const started = performance.now();
    expect(normalizePath(run)).toBe(run);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("refuses a path with an empty segment before any route sees it", async () => {
    const app = new Hono();
    app.use(routeAllowlist(["/.well-known/", "/diary"]));
    app.get("*", (c) => c.text("reached"));
    expect((await app.request("/diary/")).status).toBe(200);
    expect((await app.request(`/.well-known/${"/".repeat(8000)}x`)).status).toBe(404);
    expect((await app.request("/.well-known//oauth-authorization-server")).status).toBe(404);
  });
});
