import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { chooseTestDatabase, startTestDatabase, testDatabaseKind } from "./database.ts";

describe("choosing the test database", () => {
  it("takes PGlite when TEST_DB=pglite, without asking for Docker", async () => {
    const docker = vi.fn(async () => true);
    expect(await chooseTestDatabase("pglite", docker)).toBe("pglite");
    expect(docker).not.toHaveBeenCalled();
  });

  it("takes Postgres when Docker runs, and skips without it", async () => {
    expect(await chooseTestDatabase(undefined, async () => true)).toBe("postgres");
    expect(await chooseTestDatabase(undefined, async () => false)).toBeNull();
    expect(await chooseTestDatabase("postgres", async () => false)).toBe("postgres");
  });
});

// The run really uses the database it reports: PGlite reports itself in version().
describe.skipIf(!testDatabaseKind)(`the test database (${testDatabaseKind})`, () => {
  it("is PGlite under TEST_DB=pglite, and Postgres 17 otherwise", async () => {
    if (process.env.TEST_DB === "pglite") expect(testDatabaseKind).toBe("pglite");
    const database = await startTestDatabase();
    try {
      const result = (await database.db.execute(sql`select version() as version`)) as {
        rows: { version: string }[];
      };
      const version = String(result.rows[0]?.version);
      if (testDatabaseKind === "pglite") expect(version).toMatch(/PGlite .* wasm32/);
      else expect(version).toMatch(/^PostgreSQL 17\.(?!.*PGlite)/);
    } finally {
      await database.close();
    }
  }, 120_000);
});
