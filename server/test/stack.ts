import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createAdminApp, createPublicApp } from "../src/app.ts";
import type { AuthOverrides } from "../src/auth/auth.ts";
import type { Db } from "../src/db/client.ts";
import type { BarcodeLookup } from "../src/foods/barcode-lookup.ts";
import { TestBrowser } from "./browser.ts";
import { depsFor } from "./deps.ts";
import { testEnv } from "./env.ts";

// The public app on a loopback port, so the MCP gate fetches /jwks the way production does.
export async function startStack(
  db: Db,
  env: Record<string, string> = {},
  overrides: AuthOverrides = {},
  extra: { barcodeLookup?: BarcodeLookup } = {},
) {
  let publicApp: ReturnType<typeof createPublicApp> | undefined;
  const server = serve({
    fetch: (request, bindings) => (publicApp as NonNullable<typeof publicApp>).fetch(request, bindings),
    hostname: "127.0.0.1",
    port: 0,
  });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const deps = depsFor(db, env, overrides, `http://127.0.0.1:${port}/jwks`, extra);
  publicApp = createPublicApp(deps);
  const adminApp = createAdminApp(deps);
  return {
    deps,
    publicApp,
    adminApp,
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    browser: () => new TestBrowser(publicApp, testEnv.PUBLIC_ORIGIN),
    admin: () => new TestBrowser(adminApp, testEnv.ADMIN_ORIGIN),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;
