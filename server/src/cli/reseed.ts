// docker exec <worker container> macros reseed off [--revision <commit id>]
import { databaseUrl, offUserAgentContact } from "../config.ts";
import { createDb } from "../db/client.ts";
import { userAgent } from "../foods/off-client.ts";
import { reseedCommand } from "../sync/off/reseed.ts";

const url = databaseUrl.safeParse(process.env.DATABASE_URL);
const contact = offUserAgentContact.safeParse(process.env.OFF_USER_AGENT_CONTACT);
if (!url.success) {
  console.error("DATABASE_URL is missing or invalid.");
  process.exit(1);
}
if (!contact.success || !contact.data) {
  console.error("Set OFF_USER_AGENT_CONTACT first: Open Food Facts asks every client to name a contact.");
  process.exit(1);
}

const { pool, db } = createDb(url.data);
try {
  process.exitCode = await reseedCommand(process.argv.slice(2), {
    db,
    fetch: globalThis.fetch,
    userAgent: userAgent(contact.data),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} finally {
  await pool.end();
}
