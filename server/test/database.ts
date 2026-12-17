import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { migrate as migrateNode } from "drizzle-orm/node-postgres/migrator";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { getContainerRuntimeClient } from "testcontainers";
import { createDb, type Db } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

export interface TestDatabase {
  kind: "postgres" | "pglite";
  db: Db;
  close(): Promise<void>;
}

async function dockerAvailable(): Promise<boolean> {
  try {
    await getContainerRuntimeClient();
    return true;
  } catch {
    return false;
  }
}

// TEST_DB=pglite asks for PGlite (Postgres compiled to WASM, in process), a stand-in only, and wins
// even when Docker runs. TEST_DB=postgres asks for Postgres 17 in Testcontainers and fails without
// Docker, which is what CI wants. Otherwise Postgres when Docker runs, and without Docker the
// integration suites skip.
export async function chooseTestDatabase(
  testDb: string | undefined,
  docker: () => Promise<boolean>,
): Promise<TestDatabase["kind"] | null> {
  if (testDb === "pglite") return "pglite";
  if (testDb === "postgres") return "postgres";
  return (await docker()) ? "postgres" : null;
}

export const testDatabaseKind = await chooseTestDatabase(process.env.TEST_DB, dockerAvailable);

export interface EmptyDatabase extends TestDatabase {
  migrateFrom(folder: string): Promise<void>;
}

// A database with no migrations applied, for tests that migrate in stages.
export async function startEmptyDatabase(): Promise<EmptyDatabase> {
  if (testDatabaseKind === "postgres") {
    const container = await new PostgreSqlContainer("postgres:17").start();
    const { pool, db } = createDb(container.getConnectionUri());
    return {
      kind: "postgres",
      db,
      migrateFrom: (folder) => migrateNode(db, { migrationsFolder: folder }),
      async close() {
        await pool.end();
        await container.stop();
      },
    };
  }
  if (testDatabaseKind === "pglite") {
    const client = new PGlite({ extensions: { pg_trgm } });
    const db = drizzlePglite({ client, schema });
    return {
      kind: "pglite",
      db,
      migrateFrom: (folder) => migratePglite(db, { migrationsFolder: folder }),
      close: () => client.close(),
    };
  }
  throw new Error("No test database: start Docker, or set TEST_DB=pglite.");
}

export { migrationsFolder };

// The kind defaults to the run's choice; the e2e launcher passes its own fallback.
export async function startTestDatabase(kind = testDatabaseKind): Promise<TestDatabase> {
  if (kind === "postgres") {
    const container = await new PostgreSqlContainer("postgres:17").start();
    const { pool, db } = createDb(container.getConnectionUri());
    await migrateNode(db, { migrationsFolder });
    return {
      kind: "postgres",
      db,
      async close() {
        await pool.end();
        await container.stop();
      },
    };
  }
  if (kind === "pglite") {
    const client = new PGlite({ extensions: { pg_trgm } });
    const db = drizzlePglite({ client, schema });
    await migratePglite(db, { migrationsFolder });
    return { kind: "pglite", db, close: () => client.close() };
  }
  throw new Error("No test database: start Docker, or set TEST_DB=pglite.");
}
