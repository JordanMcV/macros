import { join } from "node:path";

const publicPort = Number(process.env.E2E_PUBLIC_PORT ?? 4310);
const adminPort = Number(process.env.E2E_ADMIN_PORT ?? 4311);

// Both listeners on localhost, which browsers treat as a secure context, so passkeys work over
// plain HTTP. The RP ID is "localhost" for both ports, as it is one host for 443 and 8443.
export const E2E = {
  publicPort,
  adminPort,
  publicOrigin: `http://localhost:${publicPort}`,
  adminOrigin: `http://localhost:${adminPort}`,
};

// The launcher writes the bootstrap link here, the way production writes it to the log. The
// directory is new for each run: playwright.config.ts creates it and removes it.
export function launcherStateFile() {
  const dir = process.env.E2E_STATE_DIR;
  if (!dir) throw new Error("E2E_STATE_DIR is not set. Run the suite through Playwright.");
  return join(dir, "launcher.json");
}
