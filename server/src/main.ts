import { serve } from "@hono/node-server";
import { ensureBootstrap } from "./accounts/bootstrap.ts";
import { createAdminApp, createEdge, createPublicApp } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import { ADMIN_PORT, loadConfig, PUBLIC_PORT } from "./config.ts";
import { createDb } from "./db/client.ts";
import { log } from "./log.ts";

const SHUTDOWN_GRACE_MS = 10_000;

const config = loadConfig();
const { pool, db } = createDb(config.DATABASE_URL);
const deps = {
  config,
  db,
  auth: createAuth(config, db),
  edge: createEdge(),
  jwksUrl: `http://127.0.0.1:${PUBLIC_PORT}/jwks`,
};

const bootstrapLink = await ensureBootstrap(db, config);
if (bootstrapLink) {
  log.warn("[Bootstrap] No admin exists. Open this link on the tailnet to enrol the first admin.", {
    bootstrap_link: bootstrapLink,
  });
}

const hostname = "0.0.0.0";
const servers = [
  serve({ fetch: createPublicApp(deps).fetch, hostname, port: PUBLIC_PORT }, (info) =>
    log.info("[Server] Listening", { listener: "public", port: info.port }),
  ),
  serve({ fetch: createAdminApp(deps).fetch, hostname, port: ADMIN_PORT }, (info) =>
    log.info("[Server] Listening", { listener: "admin", port: info.port }),
  ),
];

// A bounded request lifetime: oauth_code_replays keeps tombstones for one hour (grants.ts), which is
// safe only while no token exchange can stay in flight longer than that.
const REQUEST_TIMEOUT_MS = 30_000;
for (const server of servers) {
  if ("requestTimeout" in server) {
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.headersTimeout = REQUEST_TIMEOUT_MS;
  }
}

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("[Server] Shutting down", { signal });
  const closed = Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  const grace = setTimeout(() => {
    log.warn("[Server] Closing open connections after the grace period", { graceMs: SHUTDOWN_GRACE_MS });
    for (const server of servers) if ("closeAllConnections" in server) server.closeAllConnections();
  }, SHUTDOWN_GRACE_MS);
  await closed;
  clearTimeout(grace);
  await pool.end();
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void shutdown(signal));
