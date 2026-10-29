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

const snapshot = (basis: string, gramsPerMl: number | null) =>
  JSON.stringify({ basis, per_100: { energy_kcal: 100 }, grams_per_ml: gramsPerMl });

// The diary migrations (0012 to 0017) must apply to a diary that already holds entries.
describe.skipIf(!testDatabaseKind)(`diary migrations on a populated database (${testDatabaseKind})`, () => {
  let database: EmptyDatabase;
  let older: string;

  beforeAll(async () => {
    database = await startEmptyDatabase();
    older = migrationsUpTo("0011_operations_append_only");
    await database.migrateFrom(older);
    await database.db.execute(
      sql`insert into "user" (id, name, email) values ('u1', 'Sam', 'u1@users.macros.invalid')`,
    );
    await database.db.execute(sql`
      insert into foods (id, kind, source, source_id, source_revision, normaliser_version, name, basis, visibility, search_text)
      values ('00000000-0000-0000-0000-00000000000a', 'synced', 'off', 'a', '1', 1, 'Bread', 'mass', 'public', 'bread'),
             ('00000000-0000-0000-0000-00000000000b', 'synced', 'off', 'b', '1', 1, 'Oil', 'mass', 'public', 'oil')`);
    await database.db.execute(sql`
      insert into food_servings (id, food_id, label, amount, unit, grams, ml)
      values ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000000a', 'Slice', 1, 'item', 40, null),
             ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000000b', 'Tbsp', 1, 'item', null, 15)`);
    const entry = (
      id: string,
      food: string,
      serving: string | null,
      quantity: number,
      unit: string,
      amount: number,
      snap: string,
    ) =>
      sql`insert into diary_entries (id, user_id, local_date, meal, food_id, serving_id, quantity, quantity_unit, amount, energy_kcal, basis_snapshot, food_label, client, operation_id, resolved_time_zone)
          values (${id}, 'u1', '2026-10-01', 'lunch', ${food}, ${serving}, ${quantity}, ${unit}, ${amount}, 100, ${snap}::jsonb, 'Food', 'web', gen_random_uuid(), 'UTC')`;
    await database.db.execute(
      entry(
        "00000000-0000-0000-0000-0000000000e1",
        "00000000-0000-0000-0000-00000000000a",
        null,
        50,
        "g",
        50,
        snapshot("mass", null),
      ),
    );
    await database.db.execute(
      entry(
        "00000000-0000-0000-0000-0000000000e2",
        "00000000-0000-0000-0000-00000000000a",
        "00000000-0000-0000-0000-0000000000a1",
        2,
        "serving",
        80,
        snapshot("mass", null),
      ),
    );
    await database.db.execute(
      entry(
        "00000000-0000-0000-0000-0000000000e3",
        "00000000-0000-0000-0000-00000000000b",
        null,
        10,
        "ml",
        9.2,
        snapshot("mass", 0.92),
      ),
    );
    await database.db.execute(
      entry(
        "00000000-0000-0000-0000-0000000000e4",
        "00000000-0000-0000-0000-00000000000b",
        "00000000-0000-0000-0000-0000000000b1",
        1,
        "serving",
        13.8,
        snapshot("mass", 0.92),
      ),
    );
    await database.db.execute(sql`
      insert into diary_entries (id, user_id, local_date, meal, energy_kcal, food_label, client, operation_id, resolved_time_zone)
      values ('00000000-0000-0000-0000-0000000000e5', 'u1', '2026-10-01', 'snacks', 350, 'Cake', 'web', gen_random_uuid(), 'UTC')`);
    await database.db.execute(sql`
      insert into operations (id, user_id, client, kind, idempotency_key, request_hash, status, result)
      values ('00000000-0000-0000-0000-0000000000f1', 'u1', 'web', 'log_foods', 'old-key-0001', 'sha256:x', 'applied', '{}')`);
    await database.migrateFrom(migrationsFolder);
  }, 120_000);
  afterAll(async () => {
    rmSync(older, { recursive: true, force: true });
    await database?.close();
  });

  it("0012 backfills each existing food entry's conversion and keeps quick adds empty", async () => {
    const result = await rows(database, sql`select id, conversion from diary_entries order by id`);
    expect(result.map((row) => row.conversion)).toEqual([
      { via: "direct", grams_per_ml: null },
      { via: "serving", grams_per_ml: null },
      { via: "density", grams_per_ml: 0.92 },
      { via: "density", grams_per_ml: 0.92 },
      null,
    ]);
  });

  it("0013 lets existing operations stay as they are and guards updates", async () => {
    await expect(
      database.db.execute(
        sql`update operations set idempotency_key = 'changed-key-1' where id = '00000000-0000-0000-0000-0000000000f1'`,
      ),
    ).rejects.toThrow();
    await database.db.execute(sql`
      insert into operations (user_id, client, kind, idempotency_key, request_hash, status, result)
      values ('u1', 'web', 'log_foods', 'pending-key-1', 'sha256:y', 'pending', '{}')`);
  });

  it("0014 accepts set_goal operations", async () => {
    await database.db.execute(sql`
      insert into operations (user_id, client, kind, idempotency_key, request_hash, status, result)
      values ('u1', 'web', 'set_goal', 'goal-key-0001', 'sha256:z', 'applied', '{}')`);
  });

  it("0015 checks undone_by on existing operations", async () => {
    await expect(
      database.db.execute(
        sql`update operations set undone_by = gen_random_uuid() where id = '00000000-0000-0000-0000-0000000000f1'`,
      ),
    ).rejects.toThrow();
  });

  it("0016 adds the sync manifest beside the populated diary", async () => {
    await database.db.execute(sql`insert into sync_sources (source) values ('off')`);
    await database.db.execute(
      sql`insert into sync_units (source, unit_id, seq, cursor) values ('off', 'u1', 1, 'c1')`,
    );
    await database.db.execute(
      sql`insert into sync_rejects (source, unit_id, reason) values ('off', 'u1', 'no_name')`,
    );
    const units = await rows(database, sql`select status, attempts, read_count from sync_units`);
    expect(units).toEqual([{ status: "pending", attempts: 0, read_count: 0 }]);
    expect(await rows(database, sql`select count(*)::int as n from diary_entries`)).toEqual([{ n: 5 }]);
  });

  it("0017 adds stale_since, empty for existing sources", async () => {
    expect(await rows(database, sql`select stale_since from sync_sources`)).toEqual([{ stale_since: null }]);
  });
});
