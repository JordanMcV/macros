import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type EmptyDatabase, migrationsFolder, startEmptyDatabase, testDatabaseKind } from "./database.ts";

// A copy of the migrations folder that stops after `lastTag`, as an older release would have had it.
function migrationsUpTo(lastTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "macros-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const index = journal.entries.findIndex((entry: { tag: string }) => entry.tag === lastTag);
  if (index < 0) throw new Error(`no migration ${lastTag}`);
  journal.entries = journal.entries.slice(0, index + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

const rows = async (database: EmptyDatabase, query: ReturnType<typeof sql>) =>
  ((await database.db.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows;

// Every migration must apply to a database that already holds rows (Codex review of d27ae9e).
describe.skipIf(!testDatabaseKind)(`migrations on a populated database (${testDatabaseKind})`, () => {
  let database: EmptyDatabase;
  let older: string;

  beforeAll(async () => {
    database = await startEmptyDatabase();
    older = migrationsUpTo("0006_code_replay_created_at");
    await database.migrateFrom(older);
    await database.db.execute(sql`
      insert into "user" (id, name, email) values ('u1', 'Sam', 'u1@users.macros.invalid'), ('u2', 'Orphan', 'u2@users.macros.invalid')`);
    await database.db.execute(sql`
      insert into user_profiles (user_id, display_name, time_zone, role) values ('u1', 'Sam', 'UTC', 'admin')`);
    await database.db.execute(sql`
      insert into session (id, token, user_id, expires_at, created_at, updated_at)
      values ('s1', 't1', 'u1', now() + interval '1 day', now(), now())`);
    await database.db.execute(sql`
      insert into oauth_grants (authorization_code_id, user_id, client_id, scopes)
      values ('code-1', 'u1', 'https://claude.ai/oauth/mcp-oauth-client-metadata', '{macros:read}'),
             ('code-2', 'u2', 'https://claude.ai/oauth/mcp-oauth-client-metadata', '{macros:read}')`);
    await database.db.execute(sql`
      insert into step_up_challenges (challenge, user_id, session_id, scope, expires_at)
      values ('c1', 'u1', 's1', 'export:', now() + interval '2 minutes')`);
    await database.db.execute(sql`
      insert into account_links (kind, code_hash, target_user_id, expires_at)
      values ('device', 'hash-1', 'u1', now() + interval '10 minutes')`);
    await database.db.execute(sql`
      insert into oauth_client (id, client_id, redirect_uris)
      values ('oc1', 'https://claude.ai/oauth/claude-code-client-metadata', '{http://localhost/callback}')`);
    await database.db.execute(sql`
      insert into oauth_consent (id, client_id, user_id, scopes, created_at, updated_at)
      values ('consent-1', 'https://claude.ai/oauth/claude-code-client-metadata', 'u1', '{macros:read}', now(), now())`);
    await database.migrateFrom(migrationsFolder);
  }, 120_000);
  afterAll(async () => {
    rmSync(older, { recursive: true, force: true });
    await database?.close();
  });

  it("backfills grants with the owner's epoch, and revokes a grant whose user has no profile", async () => {
    const grants = await rows(
      database,
      sql`select authorization_code_id, auth_epoch::int as auth_epoch, revoked_reason from oauth_grants order by authorization_code_id`,
    );
    expect(grants).toEqual([
      { authorization_code_id: "code-1", auth_epoch: 0, revoked_reason: null },
      { authorization_code_id: "code-2", auth_epoch: 0, revoked_reason: "migration" },
    ]);
  });

  it("keeps sessions valid and drops open step-up challenges", async () => {
    expect(await rows(database, sql`select id, auth_epoch::int as auth_epoch from session`)).toEqual([
      { id: "s1", auth_epoch: 0 },
    ]);
    expect(await rows(database, sql`select count(*)::int as n from step_up_challenges`)).toEqual([{ n: 0 }]);
  });

  // A stored consent row makes Better Auth skip the consent page, and forgetConsent deletes rows
  // only as users approve again.
  it("deletes the consent rows stored before forgetConsent", async () => {
    expect(await rows(database, sql`select count(*)::int as n from oauth_consent`)).toEqual([{ n: 0 }]);
  });

  it("indexes verification.expires_at for the expired-row delete", async () => {
    expect(
      await rows(
        database,
        sql`select indexname from pg_indexes where indexname = 'verification_expires_at_idx'`,
      ),
    ).toEqual([{ indexname: "verification_expires_at_idx" }]);
  });

  it("ends with the constraints of a fresh database", async () => {
    const columns = await rows(
      database,
      sql`select table_name, is_nullable from information_schema.columns
          where column_name = 'auth_epoch' and table_name in ('oauth_grants', 'step_up_challenges', 'user_profiles')
          order by table_name`,
    );
    expect(columns).toEqual([
      { table_name: "oauth_grants", is_nullable: "NO" },
      { table_name: "step_up_challenges", is_nullable: "NO" },
      { table_name: "user_profiles", is_nullable: "NO" },
    ]);
    const tables = await rows(
      database,
      sql`select to_regclass('public.oauth_consent_requests') is not null as consent_requests`,
    );
    expect(tables).toEqual([{ consent_requests: true }]);
  });
});
