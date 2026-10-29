import { createEdge } from "../src/app.ts";
import { type AuthOverrides, createAuth } from "../src/auth/auth.ts";
import { createDb, type Db } from "../src/db/client.ts";
import type { BarcodeLookup } from "../src/foods/barcode-lookup.ts";
import { testConfig, testEnv } from "./env.ts";

export function depsFor(
  db: Db,
  env: Record<string, string> = {},
  overrides: AuthOverrides = {},
  jwksUrl = "http://127.0.0.1:1/jwks",
  extra: { barcodeLookup?: BarcodeLookup } = {},
) {
  const config = testConfig(env);
  return { config, db, auth: createAuth(config, db, overrides), edge: createEdge(), jwksUrl, ...extra };
}

// Deps whose database is unreachable. Use only for paths that answer before any query.
export function unitDeps(env: Record<string, string> = {}, overrides: AuthOverrides = {}) {
  return depsFor(createDb(testEnv.DATABASE_URL).db, env, overrides);
}
