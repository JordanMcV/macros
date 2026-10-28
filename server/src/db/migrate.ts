import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { z } from "zod";
import { databaseUrl } from "../config.ts";
import { log } from "../log.ts";
import { createDb } from "./client.ts";

export const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

// Needs only DATABASE_URL, so the one-shot migrate service carries no other secrets.
const url = databaseUrl.safeParse(process.env.DATABASE_URL);
if (!url.success) {
  log.error("[Migrate] Invalid DATABASE_URL", { issues: z.prettifyError(url.error) });
  process.exit(1);
}

const { pool, db } = createDb(url.data);
try {
  await migrate(db, { migrationsFolder });
  log.info("[Migrate] Migrations applied");
} finally {
  await pool.end();
}
