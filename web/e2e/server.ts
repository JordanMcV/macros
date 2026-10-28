// Starts the real macros server (both listeners, the built SPA) for the Playwright suite. It runs
// the server's own app factories in this process, the way the server's integration suites do, with
// Postgres 17 in Testcontainers when Docker runs and PGlite otherwise. CIMD fetches are served from
// the vendor documents saved in server/test/fixtures/cimd, so no request leaves the machine.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { E2E } from "./env.ts";

const serverDir = new URL("../../server/", import.meta.url);
const webDist = fileURLToPath(new URL("../dist", import.meta.url));

const CIMD_FIXTURES: Record<string, string> = {
  "https://claude.ai/oauth/mcp-oauth-client-metadata": "claude",
  "https://claude.ai/oauth/claude-code-client-metadata": "claude-code",
  "https://chatgpt.com/oauth/client.json": "chatgpt",
};

async function fixtureMetadataFetch(input: RequestInfo | URL) {
  const url = input instanceof Request ? input.url : String(input);
  const name = CIMD_FIXTURES[url];
  if (!name) return new Response("not found", { status: 404 });
  const body = readFileSync(new URL(`test/fixtures/cimd/${name}.json`, serverDir), "utf8");
  return new Response(body, { headers: { "content-type": "application/json" } });
}

function writeState(state: { bootstrapLink?: string; database?: string; skip?: string }) {
  writeFileSync(E2E.stateFile, JSON.stringify(state));
}

// Keeps Playwright's readiness check happy when the suite has to skip.
function serveSkip(reason: string) {
  writeState({ skip: reason });
  console.error(`[E2E] ${reason}`);
  createServer((_, response) => response.end("skipped")).listen(E2E.publicPort, "localhost");
}

async function start() {
  if (!existsSync(`${webDist}/index.html`)) {
    throw new Error("web/dist is missing. Run the web build first (corepack pnpm --filter @macros/web e2e).");
  }
  // The server's test database helper reads TEST_DB when it loads. PGlite is the fallback.
  process.env.TEST_DB ??= "pglite";
  const { startTestDatabase, testDatabaseKind } = await import(new URL("test/database.ts", serverDir).href);
  if (!testDatabaseKind) return serveSkip("No database: Docker is not running and PGlite is not enabled.");
  const database = await startTestDatabase();

  const { parseConfig } = await import(new URL("src/config.ts", serverDir).href);
  const { createAdminApp, createEdge, createPublicApp } = await import(new URL("src/app.ts", serverDir).href);
  const { createAuth } = await import(new URL("src/auth/auth.ts", serverDir).href);
  const { ensureBootstrap } = await import(new URL("src/accounts/bootstrap.ts", serverDir).href);
  // @hono/node-server is a server dependency, so resolve it from there.
  const fromServer = createRequire(new URL("package.json", serverDir));
  const { serve } = await import(pathToFileURL(fromServer.resolve("@hono/node-server")).href);

  const parsed = parseConfig({
    DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
    PUBLIC_ORIGIN: E2E.publicOrigin,
    ADMIN_ORIGIN: E2E.adminOrigin,
    RP_ID: "localhost",
    BETTER_AUTH_SECRET: "e2e-secret-e2e-secret-e2e-secret-0000",
    ALERT_WEBHOOK_URL: "https://hooks.example/macros",
    TZ: "Europe/Dublin",
    // Not the loopback peer, so the server ignores forwarding headers from the browser.
    TRUSTED_PROXY_IP: "10.213.7.2",
    WEB_DIST_DIR: webDist,
  });
  if (!parsed.success) throw parsed.error;
  const config = parsed.data;
  const deps = {
    config,
    db: database.db,
    auth: createAuth(config, database.db, { fetchClientMetadataResource: fixtureMetadataFetch }),
    edge: createEdge(),
    jwksUrl: `${E2E.publicOrigin}/jwks`,
  };

  const bootstrapLink = await ensureBootstrap(database.db, config);
  writeState({ bootstrapLink, database: database.kind });
  serve({ fetch: createAdminApp(deps).fetch, hostname: "localhost", port: E2E.adminPort });
  serve({ fetch: createPublicApp(deps).fetch, hostname: "localhost", port: E2E.publicPort });
  console.log(`[E2E] macros on ${E2E.publicOrigin} and ${E2E.adminOrigin}, database ${database.kind}`);

  const stop = async () => {
    await database.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

await start();
