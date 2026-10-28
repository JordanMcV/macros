// docker exec <server container> macros recovery-link <user id or display name>
// Prints a single-use recovery link, valid for 10 minutes (SDD 9.1 host recovery).
import { hostRecoveryLink } from "../accounts/host-recovery.ts";
import { loadConfig } from "../config.ts";
import { createDb } from "../db/client.ts";
import { log } from "../log.ts";

const query = process.argv[2]?.trim();
if (!query) {
  console.error("usage: macros recovery-link <user id or display name>");
  process.exit(64);
}

const config = loadConfig();
const { pool, db } = createDb(config.DATABASE_URL);
try {
  const result = await hostRecoveryLink(db, config, query);
  if (result.ok) {
    log.info("[Accounts] Host recovery link issued", { display_name: result.displayName });
    console.log(`Recovery link for ${result.displayName}, valid until ${result.expiresAt.toISOString()}:`);
    console.log(result.url);
  } else {
    console.error(
      result.matches.length === 0
        ? `No user matches "${query}".`
        : `"${query}" matches several users; use the user id.`,
    );
    for (const match of result.matches) console.error(`  ${match.userId}  ${match.displayName}`);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
