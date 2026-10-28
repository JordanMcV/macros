import { tmpdir } from "node:os";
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
  // The launcher writes the bootstrap link here, the way production writes it to the log.
  stateFile: join(tmpdir(), `macros-e2e-${publicPort}.json`),
};
