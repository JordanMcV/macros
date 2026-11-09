import { join } from "node:path";

const publicPort = Number(process.env.E2E_PUBLIC_PORT ?? 4310);

// The listener runs on localhost, which browsers treat as a secure context, so passkeys work over
// plain HTTP. The RP ID is "localhost".
export const E2E = {
  publicPort,
  publicOrigin: `http://localhost:${publicPort}`,
};

// The launcher writes the seeded invite link here, as `macros invite` prints it on the host. The
// directory is new for each run: playwright.config.ts creates it and removes it.
export function launcherStateFile() {
  const dir = process.env.E2E_STATE_DIR;
  if (!dir) throw new Error("E2E_STATE_DIR is not set. Run the suite through Playwright.");
  return join(dir, "launcher.json");
}
