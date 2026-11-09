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
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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

  it("serves hashed assets with an immutable cache", async () => {
    const asset = await publicApp.request("/assets/index-Fx1x2.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("serves WebAssembly with its media type, which streaming compilation needs", async () => {
    const asset = await publicApp.request("/assets/zxing_reader-Ab12.wasm");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("application/wasm");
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

describe("asset path handling", () => {
  // The asset handler marks its own 404 with no-store, so these prove the request reached it.
  const reachesHandler = async (path: string) => {
    const res = await publicApp.request(path);
    expect(res.status, path).toBe(404);
    expect(res.headers.get("cache-control"), `${path} reached the asset handler`).toBe("no-store");
  };

  it.each([
    "/assets/%2e%2e%2findex.html",
    "/assets/..%2findex.html",
    "/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
    "/assets/%252e%252e%252findex.html",
    "/assets/..%5cindex.html",
    "/assets/%5c..%5c..%5cindex.html",
    "/assets/.hidden",
    "/assets/missing.js",
    "/assets/%E0%A4%A",
  ])("refuses %s inside the asset handler", reachesHandler);

  it("refuses a symlink in dist/assets that points outside it", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, cpSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { testEnv } = await import("../../test/env.ts");
    const root = mkdtempSync(join(tmpdir(), "macros-dist-"));
    try {
      const dist = join(root, "dist");
      cpSync(testEnv.WEB_DIST_DIR, dist, { recursive: true });
      mkdirSync(join(root, "outside"));
      writeFileSync(join(root, "outside", "secret.txt"), "outside the assets directory");
      symlinkSync(join(root, "outside", "secret.txt"), join(dist, "assets", "leak.js"));
      symlinkSync(join(root, "outside"), join(dist, "assets", "dir"));
      const app = createPublicApp(unitDeps({ WEB_DIST_DIR: dist }));
      for (const path of ["/assets/leak.js", "/assets/dir/secret.txt"]) {
        const res = await app.request(path);
        expect(res.status, path).toBe(404);
        expect(await res.text()).not.toContain("outside the assets directory");
      }
      expect((await app.request("/assets/index-Fx1x2.js")).status).toBe(200);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("HTML security headers", () => {
  it("serves /error as an SPA page on both listeners", async () => {
    for (const app of [publicApp, adminApp]) {
      const res = await app.request("/error?error=invalid_request");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
  });

  it("adds the headers to any HTML response that lacks them", async () => {
    const { Hono } = await import("hono");
    const { htmlSecurityHeaders } = await import("./spa.ts");
    const app = new Hono();
    app.use(htmlSecurityHeaders);
    app.get(
      "/library",
      () => new Response("<p>library page</p>", { headers: { "content-type": "text/html" } }),
    );
    app.get("/json", (c) => c.json({ ok: true }));
    const html = await app.request("/library");
    expect(html.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(html.headers.get("referrer-policy")).toBe("no-referrer");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html.headers.get("cache-control")).toBe("no-store");
    expect((await app.request("/json")).headers.get("content-security-policy")).toBeNull();
  });
});
