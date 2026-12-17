import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { authorize, exchangeCode, fixtureMetadataFetch, seedUser, signIn, stepUp } from "./flows.ts";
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

  it("passes the signing key check on a database that no OAuth client has used", async () => {
    const checks = (await run(database, restoreSql("checks.sql"))).map((line) => line.split("|"));
    expect(checks.find(([name]) => name?.startsWith("JWKS"))?.slice(1)).toEqual(["true", "0 keys"]);
  });

  it("passes every check on a healthy database, then leaves no restored session or grant usable", async () => {
    await seedUser(database.db, { role: "admin", name: "Admin" });
    const { authenticator } = await seedUser(database.db);
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
    expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(200);
    const health = await browser.json("/api/account/health-tokens", {
      label: "iPhone",
      step_up: await stepUp(browser, authenticator, "health_token.create"),
    });
    expect(health.status).toBe(201);
    const claim = () =>
      stack.publicApp.request("/api/health-export/claim", {
        method: "POST",
        headers: { authorization: `Bearer ${health.body.token}`, "content-type": "application/json" },
        body: "{}",
      });
    expect((await claim()).status).toBe(200);

    const checks = (await run(database, restoreSql("checks.sql"))).map((line) => line.split("|"));
    expect(checks.length).toBe(6);
    for (const [name, ok, detail] of checks) expect(ok, `${name}: ${detail}`).toBe("true");

    await run(database, restoreSql("revoke-restored-auth.sql"));
    expect((await browser.json("/api/account")).status).toBe(401);
    expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(401);
    expect((await claim()).status).toBe(401);
    const counts = await database.db.execute(
      sql`select (select count(*) from session)::int as sessions, (select count(*) from oauth_grants where revoked_at is null)::int as grants,
                 (select count(*) from health_tokens where revoked_at is null)::int as health_tokens`,
    );
    expect((counts as unknown as { rows: unknown[] }).rows[0]).toEqual({
      sessions: 0,
      grants: 0,
      health_tokens: 0,
    });
  });

  it("revokes iPhone app tokens and spends open app link codes", async () => {
    const { userId } = await seedUser(database.db);
    const digest = (n: number) => String(n).repeat(64);
    await database.db.execute(
      sql`insert into app_tokens (user_id, token_digest, device_name, auth_epoch) values (${userId}, ${digest(1)}, 'iPhone', 0)`,
    );
    await database.db.execute(
      sql`insert into app_link_codes (user_id, code_digest, challenge, auth_epoch, expires_at) values (${userId}, ${digest(2)}, ${"a".repeat(43)}, 0, now() + interval '1 minute')`,
    );
    await run(database, restoreSql("revoke-restored-auth.sql"));
    const counts = await database.db.execute(
      sql`select (select count(*) from app_tokens where revoked_at is null)::int as tokens, (select count(*) from app_link_codes where consumed_at is null)::int as codes`,
    );
    expect((counts as unknown as { rows: unknown[] }).rows[0]).toEqual({ tokens: 0, codes: 0 });
  });

  it("runs on a database from before migration 0022, which has no app tokens", async () => {
    const statements = restoreSql("revoke-restored-auth.sql");
    const line = statements.split("\n").find((text) => text.includes("app_tokens"));
    expect(line).toMatch(/^DO \$\$ BEGIN IF to_regclass\('public\.app_tokens'\) IS NOT NULL THEN /);
    await database.db.execute(sql`alter table app_tokens rename to app_tokens_hidden`);
    await database.db.execute(sql`alter table app_link_codes rename to app_link_codes_hidden`);
    try {
      await run(database, statements);
    } finally {
      await database.db.execute(sql`alter table app_tokens_hidden rename to app_tokens`);
      await database.db.execute(sql`alter table app_link_codes_hidden rename to app_link_codes`);
    }
  });

  it("runs on a database from before migration 0019, which has no Health export tokens", async () => {
    const statements = restoreSql("revoke-restored-auth.sql");
    const health = statements.split("\n").find((line) => line.includes("health_tokens"));
    expect(health).toMatch(/^DO \$\$ BEGIN IF to_regclass\('public\.health_tokens'\) IS NOT NULL THEN /);
    await database.db.execute(sql`alter table health_tokens rename to health_tokens_hidden`);
    try {
      await run(database, statements);
    } finally {
      await database.db.execute(sql`alter table health_tokens_hidden rename to health_tokens`);
    }
  });
});
