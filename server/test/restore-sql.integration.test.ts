import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { authorize, exchangeCode, fixtureMetadataFetch, seedUser, signIn } from "./flows.ts";
import { callTool } from "./mcp-client.ts";
import { type Stack, startStack } from "./stack.ts";

const restoreSql = (name: string) =>
  readFileSync(new URL(`../../deploy/restore/${name}`, import.meta.url), "utf8");

// Statements one at a time, so the same file runs on node-postgres and PGlite alike.
async function run(database: TestDatabase, text: string) {
  const statements = text
    .split(/;\s*$/m)
    .map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
    .filter((statement) => statement && !/^(BEGIN|COMMIT)$/i.test(statement));
  const rows: string[] = [];
  await database.db.transaction(async (tx) => {
    for (const statement of statements) {
      const result = (await tx.execute(sql.raw(statement))) as unknown as { rows: Record<string, unknown>[] };
      for (const row of result.rows ?? []) rows.push(String(Object.values(row)[0]));
    }
  });
  return rows;
}

// deploy/restore-test.sh runs these files with psql; this proves them against the real schema.
describe.skipIf(!testDatabaseKind)(`restore SQL (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  it("passes every check on a healthy database, then leaves no restored session or grant usable", async () => {
    await seedUser(database.db, { role: "admin", name: "Admin" });
    const { authenticator } = await seedUser(database.db);
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
    expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(200);

    const checks = (await run(database, restoreSql("checks.sql"))).map((line) => line.split("|"));
    expect(checks.length).toBe(6);
    for (const [name, ok, detail] of checks) expect(ok, `${name}: ${detail}`).toBe("true");

    await run(database, restoreSql("revoke-restored-auth.sql"));
    expect((await browser.json("/api/account")).status).toBe(401);
    expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(401);
    const counts = await database.db.execute(
      sql`select (select count(*) from session)::int as sessions, (select count(*) from oauth_grants where revoked_at is null)::int as grants`,
    );
    expect((counts as unknown as { rows: unknown[] }).rows[0]).toEqual({ sessions: 0, grants: 0 });
  });
});
