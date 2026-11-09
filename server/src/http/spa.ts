import { readFile, realpath } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { log } from "../log.ts";
import type { Listener } from "./edge.ts";

// Plan step 1.11: the SPA (web/, built by Vite) is served by this process. Only an explicit list of
// paths returns index.html; everything else keeps the JSON 404. The diary pages (M4) are on both
// listeners.
const SHARED_PAGES = [
  "/",
  "/sign-in",
  "/consent",
  "/link",
  "/account",
  "/error",
  "/diary",
  "/foods",
  "/foods/new",
  "/goals",
  "/reports",
];

export const SPA_PATHS: Record<Listener, readonly string[]> = {
  public: SHARED_PAGES,
  admin: [...SHARED_PAGES, "/admin", "/admin/invites", "/admin/audit"],
};

// Pages with a date segment. The pattern takes the YYYY-MM-DD shape only; the SPA checks the date.
const ISO_DATE_SEGMENT = ":date{[0-9]{4}-[0-9]{2}-[0-9]{2}}";
export const SPA_PATTERNS = [`/diary/${ISO_DATE_SEGMENT}`, `/diary/${ISO_DATE_SEGMENT}/add`];

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // The barcode scanner compiles its WebAssembly decoder; this allows that and no other eval.
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

export const HTML_SECURITY_HEADERS = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

// Backstop for every listener: any HTML response, including one a library renders, gets the
// security headers and is not cached, unless its handler set them itself.
export const htmlSecurityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  if (!c.res.headers.get("content-type")?.toLowerCase().startsWith("text/html")) return;
  const headers = new Headers(c.res.headers);
  for (const [name, value] of Object.entries({ ...HTML_SECURITY_HEADERS, "cache-control": "no-store" })) {
    if (!headers.has(name)) headers.set(name, value);
  }
  // A copy, because a response built elsewhere can have immutable headers.
  c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers });
};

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
  ".wasm": "application/wasm",
};

// no-store: a miss must not be cached under a content-hashed name. Tests also use it to tell this
// handler's 404 from the router's.
const notFound = (c: Context) => c.json({ error: "not_found" }, 404, { "cache-control": "no-store" });

// Resolves a request path inside a directory, or undefined when it would leave it.
function inside(directory: string, relative: string): string | undefined {
  const target = normalize(join(directory, relative));
  return target.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`) ? target : undefined;
}

// Lexical containment does not stop a symlink inside the directory from pointing outside it, so the
// resolved path must be inside the resolved directory as well.
async function resolvedInside(directory: string, file: string): Promise<boolean> {
  try {
    const [realDirectory, realFile] = await Promise.all([realpath(directory), realpath(file)]);
    return realFile.startsWith(`${realDirectory}${sep}`);
  } catch {
    return false;
  }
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
  for (const path of [...SPA_PATHS[listener], ...SPA_PATTERNS]) app.get(path, serveIndex);
  // The allowlist lets /diary/ through as a prefix; anything the patterns miss stops here.
  app.get("/diary/*", notFound);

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
    const body = file && (await resolvedInside(assets, file)) ? await readOrUndefined(file) : undefined;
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
