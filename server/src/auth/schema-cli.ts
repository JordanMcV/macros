// Read only by `pnpm db:auth-schema`: the Better Auth CLI loads `auth` from this file.
import { drizzle } from "drizzle-orm/node-postgres";
import { parseConfig } from "../config.ts";
import type { Db } from "../db/client.ts";
import { createAuth } from "./auth.ts";

const config = parseConfig({
  DATABASE_URL: "postgres://unused@localhost/unused",
  PUBLIC_ORIGIN: "https://macros.invalid",
  ADMIN_ORIGIN: "https://macros.invalid:8443",
  RP_ID: "macros.invalid",
  BETTER_AUTH_SECRET: "schema-generation-only-secret-000000",
  ALERT_WEBHOOK_URL: "https://hooks.invalid/x",
  TZ: "UTC",
  TRUSTED_PROXY_IP: "127.0.0.1",
});
if (!config.success) throw config.error;

export const auth = createAuth(config.data, drizzle.mock() as unknown as Db);
