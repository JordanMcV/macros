import { serve } from "@hono/node-server";
import { createEdge, createPublicApp } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import { loadConfig, PUBLIC_PORT } from "./config.ts";
import { createDb } from "./db/client.ts";
import { barcodeLookupFromConfig } from "./foods/barcode-lookup.ts";
import { createShutdown } from "./lifecycle.ts";
import { log } from "./log.ts";

const config = loadConfig();
const { pool, db } = createDb(config.DATABASE_URL);
const deps = {
  config,
  db,
  auth: createAuth(config, db),
  edge: createEdge(),
  jwksUrl: `http://127.0.0.1:${PUBLIC_PORT}/jwks`,
  barcodeLookup: barcodeLookupFromConfig(config, db, fetch),
};

if (!config.OFF_USER_AGENT_CONTACT) {
  log.info("[Foods] Open Food Facts barcode lookup is disabled: OFF_USER_AGENT_CONTACT is not set");
}

const hostname = "0.0.0.0";
const servers = [
  serve({ fetch: createPublicApp(deps).fetch, hostname, port: PUBLIC_PORT }, (info) =>
    log.info("[Server] Listening", { port: info.port }),
  ),
];

// Bounds how long a request may take to arrive. The one-hour tombstone retention (grants.ts) rests on
// the exchange's own five-minute limit (auth/exchange-clock.ts), because this does not bound how
// long a handler runs.
const REQUEST_TIMEOUT_MS = 30_000;
for (const server of servers) {
  if ("requestTimeout" in server) {
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.headersTimeout = REQUEST_TIMEOUT_MS;
  }
}

const shutdown = createShutdown({ servers, pool });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void shutdown(signal));
