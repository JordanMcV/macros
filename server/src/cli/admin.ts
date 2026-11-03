// docker exec <server container> macros invite | user | health-token ... (see HOST_ADMIN_USAGE)
// Admin and token actions with shell access as the authority. They work with ADMIN_ENABLED off.
import { hostAdminCommand } from "../accounts/host-admin.ts";
import { loadConfig } from "../config.ts";
import { createDb } from "../db/client.ts";

const config = loadConfig();
const { pool, db } = createDb(config.DATABASE_URL);
try {
  process.exitCode = await hostAdminCommand(process.argv.slice(2), {
    db,
    config,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} finally {
  await pool.end();
}
