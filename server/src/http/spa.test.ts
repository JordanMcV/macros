import { describe, expect, it } from "vitest";
import { unitDeps } from "../../test/deps.ts";
import { createAdminApp, createPublicApp } from "../app.ts";
import { SPA_PATHS } from "./spa.ts";

const deps = unitDeps();
const publicApp = createPublicApp(deps);
const adminApp = createAdminApp(deps);

describe("serving the web shell", () => {
  it.each(SPA_PATHS.public)("public %s returns index.html with the security headers", async (path) => {
    const res = await publicApp.request(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("macros fixture");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each(["/admin", "/admin/invites", "/admin/audit"])(
    "admin page %s exists on the admin listener only",
    async (path) => {
      expect((await adminApp.request(path)).status).toBe(200);
      expect((await publicApp.request(path)).status).toBe(404);
    },
  );

  it.each(["/diary/2026-10-26", "/diary/2026-10-26/add"])(
    "%s returns index.html on both listeners",
    async (path) => {
      for (const app of [publicApp, adminApp]) {
        const res = await app.request(path);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("macros fixture");
        expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      }
    },
  );

  it.each([
    "/anything",
    "/account/extra",
    "/index.html",
    "/sign-in.html",
    "/diary/today",
    "/diary/2026-10-26/edit",
    "/diary/2026-10-26/add/more",
    "/diary/20261026",
    "/diary/2026-10-26x",
    "/foods/old",
  ])("%s keeps the JSON 404", async (path) => {
    const res = await publicApp.request(path);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("serves hashed assets with an immutable cache, and nothing outside the assets directory", async () => {
    const asset = await publicApp.request("/assets/index-Fx1x2.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    for (const path of [
      "/assets/missing.js",
      "/assets/../index.html",
      "/assets/%2e%2e/index.html",
      "/assets/.hidden",
      "/assets/%E0%A4%A",
    ]) {
      expect((await publicApp.request(path)).status, path).toBe(404);
    }
  });

  it("serves the favicon", async () => {
    const res = await publicApp.request("/favicon.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
  });

  it("answers 503 web_not_built when the SPA is missing", async () => {
    const app = createPublicApp(unitDeps({ WEB_DIST_DIR: "/nonexistent/macros-web-dist" }));
    const res = await app.request("/");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "web_not_built" });
  });
});
