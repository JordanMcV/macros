// docker exec <worker container> macros sync status | retry <source> <unit> | skip <source> <unit> --reason "..."
import { databaseUrl } from "../config.ts";
import { createDb } from "../db/client.ts";
import { syncCommand } from "../sync/commands.ts";

const url = databaseUrl.safeParse(process.env.DATABASE_URL);
if (!url.success) {
  console.error("DATABASE_URL is missing or invalid.");
  process.exit(1);
}

const { pool, db } = createDb(url.data);
try {
  process.exitCode = await syncCommand(process.argv.slice(2), {
    db,
    now: () => new Date(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} finally {
  await pool.end();
}
