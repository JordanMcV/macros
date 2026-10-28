import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { Context, Hono } from "hono";
import { log } from "../log.ts";
import type { Listener } from "./edge.ts";

// Plan step 1.11: the SPA (web/, built by Vite) is served by this process. Only an explicit list of
// paths returns index.html; everything else keeps the JSON 404.
export const SPA_PATHS: Record<Listener, readonly string[]> = {
  public: ["/", "/sign-in", "/consent", "/link", "/account"],
  admin: ["/", "/sign-in", "/consent", "/link", "/account", "/admin", "/admin/invites", "/admin/audit"],
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-cache",
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".map": "application/json",
};

const notFound = (c: Context) => c.json({ error: "not_found" }, 404);

// Resolves a request path inside a directory, or undefined when it would leave it.
function inside(directory: string, relative: string): string | undefined {
  const target = normalize(join(directory, relative));
  return target.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`) ? target : undefined;
}

async function readOrUndefined(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch {
    return undefined;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: mounts on either listener app, whatever its Env.
export function mountSpa(app: Hono<any>, listener: Listener, distDir: string) {
  const root = normalize(distDir);
  const assets = join(root, "assets");

  const serveIndex = async (c: Context) => {
    const index = await readOrUndefined(join(root, "index.html"));
    if (!index) {
      log.warn("[Web] index.html missing; the SPA is not built", { dist_dir: root });
      return c.json({ error: "web_not_built" }, 503);
    }
    return c.body(new Uint8Array(index), 200, HTML_HEADERS);
  };
  for (const path of SPA_PATHS[listener]) app.get(path, serveIndex);

  // Vite names assets by content hash, so they never change under a name.
  app.get("/assets/*", async (c) => {
    let relative: string;
    try {
      relative = decodeURIComponent(c.req.path.slice("/assets/".length));
    } catch {
      return notFound(c);
    }
    const file =
      relative && !relative.split("/").some((part) => part.startsWith("."))
        ? inside(assets, relative)
        : undefined;
    const body = file ? await readOrUndefined(file) : undefined;
    if (!file || !body) return notFound(c);
    return c.body(new Uint8Array(body), 200, {
      "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    });
  });

  app.get("/favicon.svg", async (c) => {
    const body = await readOrUndefined(join(root, "favicon.svg"));
    if (!body) return notFound(c);
    return c.body(new Uint8Array(body), 200, {
      "content-type": "image/svg+xml",
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
  });
}
