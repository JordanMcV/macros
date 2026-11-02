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

// The diary migrations (0012 to 0016) must apply to a diary that already holds entries.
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
});

// 0017 must keep the sync state an 0016 release wrote.
describe.skipIf(!testDatabaseKind)(`sync migration 0017 on existing sync state (${testDatabaseKind})`, () => {
  let database: EmptyDatabase;

  beforeAll(async () => {
    database = await startEmptyDatabase();
    await database.migrateFrom(migrationsUpTo("0016_sync_manifest"));
  }, 120_000);
  afterAll(() => database?.close());

  it("adds stale_since as NULL and keeps sources, units, and rejects", async () => {
    await database.db.execute(sql`
      insert into sync_sources (source, cursor, cursor_seq, consecutive_failures, next_allowed_at, last_success_at, newest_upstream_at, open_gaps)
      values ('off', 'c1', 1, 2, '2026-10-29T18:00:00Z', '2026-10-29T12:00:00Z', '2026-10-28T00:00:00Z',
              '[{"from":"2026-10-02T00:00:00.000Z","to":"2026-10-03T00:00:00.000Z","unit_id":"u2"}]')`);
    await database.db.execute(sql`
      insert into sync_units (source, unit_id, seq, status, cursor, applied_at, read_count)
      values ('off', 'u1', 1, 'applied', 'c1', '2026-10-29T12:00:00Z', 10),
             ('off', 'u2', 2, 'skipped', 'c2', null, 0)`);
    await database.db.execute(
      sql`insert into sync_rejects (source, unit_id, reason) values ('off', 'u1', 'no_name')`,
    );
    expect(
      await rows(
        database,
        sql`select column_name from information_schema.columns where table_name = 'sync_sources' and column_name = 'stale_since'`,
      ),
    ).toEqual([]);

    await database.migrateFrom(migrationsFolder);

    expect(
      await rows(
        database,
        sql`select cursor, cursor_seq, consecutive_failures, newest_upstream_at::text as newest, open_gaps, stale_since from sync_sources`,
      ),
    ).toEqual([
      {
        cursor: "c1",
        cursor_seq: 1,
        consecutive_failures: 2,
        newest: "2026-10-28 00:00:00+00",
        open_gaps: [{ from: "2026-10-02T00:00:00.000Z", to: "2026-10-03T00:00:00.000Z", unit_id: "u2" }],
        stale_since: null,
      },
    ]);
    expect(
      await rows(database, sql`select unit_id, status, read_count from sync_units order by seq`),
    ).toEqual([
      { unit_id: "u1", status: "applied", read_count: 10 },
      { unit_id: "u2", status: "skipped", read_count: 0 },
    ]);
    expect(await rows(database, sql`select count(*)::int as n from sync_rejects`)).toEqual([{ n: 1 }]);
  });
});

// 0018 adds saved meals beside a populated 0017 diary and widens the operation kinds without
// touching existing operations.
describe.skipIf(!testDatabaseKind)(
  `saved meals migration 0018 on a populated diary (${testDatabaseKind})`,
  () => {
    let database: EmptyDatabase;
    let older: string;
    const food = "00000000-0000-0000-0000-00000000000a";
    const serving = "00000000-0000-0000-0000-0000000000a1";
    const entry = "00000000-0000-0000-0000-0000000000e1";
    const operation = "00000000-0000-0000-0000-0000000000f1";

    beforeAll(async () => {
      database = await startEmptyDatabase();
      older = migrationsUpTo("0017_sync_stale_since");
      await database.migrateFrom(older);
      await database.db.execute(
        sql`insert into "user" (id, name, email) values ('u1', 'Sam', 'u1@users.macros.invalid')`,
      );
      await database.db.execute(sql`
      insert into foods (id, kind, source, source_id, source_revision, normaliser_version, name, basis, visibility, search_text)
      values (${food}, 'synced', 'off', 'a', '1', 1, 'Bread', 'mass', 'public', 'bread')`);
      await database.db.execute(sql`
      insert into food_servings (id, food_id, label, amount, unit, grams)
      values (${serving}, ${food}, 'Slice', 1, 'item', 40)`);
      await database.db.execute(sql`
      insert into diary_entries (id, user_id, local_date, meal, food_id, serving_id, quantity, quantity_unit, amount, energy_kcal, basis_snapshot, conversion, food_label, client, operation_id, resolved_time_zone)
      values (${entry}, 'u1', '2026-10-01', 'lunch', ${food}, ${serving}, 2, 'serving', 80, 190,
              ${snapshot("mass", null)}::jsonb, '{"via":"serving","grams_per_ml":null}'::jsonb, 'Bread', 'web',
              ${operation}, 'UTC')`);
      await database.db.execute(sql`
      insert into operations (id, user_id, client, kind, idempotency_key, request_hash, resolved_date, status, affected, result)
      values (${operation}, 'u1', 'web', 'log_foods', 'old-key-0001', 'sha256:x', '2026-10-01', 'applied',
              ${JSON.stringify([entry])}::jsonb, ${JSON.stringify({ items: [{ entry_id: entry, version: 1 }] })}::jsonb)`);
      await expect(
        database.db.execute(sql`
        insert into operations (user_id, client, kind, idempotency_key, request_hash, status, result)
        values ('u1', 'web', 'log_saved_meal', 'too-early-01', 'sha256:y', 'applied', '{}')`),
      ).rejects.toThrow();
      await database.migrateFrom(migrationsFolder);
    }, 120_000);
    afterAll(async () => {
      rmSync(older, { recursive: true, force: true });
      await database?.close();
    });

    it("keeps existing entries and operations as they were", async () => {
      expect(await rows(database, sql`select id, kind, status, affected, result from operations`)).toEqual([
        {
          id: operation,
          kind: "log_foods",
          status: "applied",
          affected: [entry],
          result: { items: [{ entry_id: entry, version: 1 }] },
        },
      ]);
      expect(await rows(database, sql`select id, quantity, version from diary_entries`)).toEqual([
        { id: entry, quantity: 2, version: 1 },
      ]);
    });

    it("accepts the new operation kinds and saved meals that name existing foods and servings", async () => {
      for (const kind of ["log_saved_meal", "create_saved_meal"]) {
        await database.db.execute(sql`
        insert into operations (user_id, client, kind, idempotency_key, request_hash, status, result)
        values ('u1', 'web', ${kind}, ${`${kind}-key`}, 'sha256:z', 'applied', '{}')`);
      }
      await database.db.execute(sql`
      insert into saved_meals (id, user_id, name) values ('00000000-0000-0000-0000-0000000000c1', 'u1', 'Lunch')`);
      await database.db.execute(sql`
      insert into saved_meal_items (saved_meal_id, position, food_id, serving_id, quantity, quantity_unit, food_revision)
      values ('00000000-0000-0000-0000-0000000000c1', 0, ${food}, ${serving}, 2, 'serving', 'r1')`);
      expect(await rows(database, sql`select version, deleted_at from saved_meals`)).toEqual([
        { version: 1, deleted_at: null },
      ]);
      await expect(
        database.db.execute(sql`delete from food_servings where id = ${serving}`),
      ).rejects.toThrow();
    });
  },
);

// 0019 adds the Apple Health export beside a populated 0018 diary. It only expands: existing day
// records get three null columns and pass the new checks.
describe.skipIf(!testDatabaseKind)(
  `Health export migration 0019 on a populated diary (${testDatabaseKind})`,
  () => {
    let database: EmptyDatabase;
    let older: string;
    const totals = (value: unknown) => JSON.stringify(value);

    beforeAll(async () => {
      database = await startEmptyDatabase();
      older = migrationsUpTo("0018_saved_meals");
      await database.migrateFrom(older);
      await database.db.execute(
        sql`insert into "user" (id, name, email) values ('u1', 'Sam', 'u1@users.macros.invalid')`,
      );
      await database.db.execute(sql`
      insert into user_profiles (user_id, display_name, time_zone, auth_epoch) values ('u1', 'Sam', 'Europe/Dublin', 2)`);
      await database.db.execute(sql`
      insert into day_records (user_id, local_date, water_ml, completed_at, edited_after_completion)
      values ('u1', '2026-10-01', 500, now(), true), ('u1', '2026-10-02', null, null, false)`);
      await database.migrateFrom(migrationsFolder);
    }, 120_000);
    afterAll(async () => {
      rmSync(older, { recursive: true, force: true });
      await database?.close();
    });

    it("keeps existing day records, with no Health claim", async () => {
      expect(
        await rows(
          database,
          sql`select local_date::text as date, water_ml, completed_at is not null as completed, edited_after_completion,
                   health_claimed_at, health_totals, health_at
            from day_records order by local_date`,
        ),
      ).toEqual([
        {
          date: "2026-10-01",
          water_ml: 500,
          completed: true,
          edited_after_completion: true,
          health_claimed_at: null,
          health_totals: null,
          health_at: null,
        },
        {
          date: "2026-10-02",
          water_ml: null,
          completed: false,
          edited_after_completion: false,
          health_claimed_at: null,
          health_totals: null,
          health_at: null,
        },
      ]);
    });

    it("sets the three Health columns together, with four numbers or nulls", async () => {
      const claim = (values: unknown, claimed = "now()", at = "now()") =>
        database.db.execute(sql`
        update day_records set health_claimed_at = ${sql.raw(claimed)}, health_totals = ${values}::jsonb,
               health_at = ${sql.raw(at)}
        where user_id = 'u1' and local_date = '2026-10-01'`);
      const good = { energy_kcal: 1820.5, protein_g: null, carbohydrate_g: 0, fat_g: 61.2 };
      for (const bad of [
        { ...good, salt_g: 1 },
        { energy_kcal: 1, protein_g: 2, carbohydrate_g: 3 },
        ...Object.keys(good).flatMap((key) => [
          { ...good, [key]: -1 },
          { ...good, [key]: "61.2" },
          { ...good, [key]: [61.2] },
        ]),
        [1, 2, 3, 4],
      ]) {
        await expect(claim(totals(bad)), JSON.stringify(bad)).rejects.toThrow();
      }
      await expect(claim(null)).rejects.toThrow();
      await expect(claim(totals(good), "null")).rejects.toThrow();
      await expect(claim(totals(good), "now()", "null")).rejects.toThrow();
      await claim(totals(good));
      expect(
        await rows(database, sql`select health_totals from day_records where local_date = '2026-10-01'`),
      ).toEqual([{ health_totals: good }]);
      await database.db.execute(sql`
      update day_records set health_claimed_at = null, health_totals = null, health_at = null
      where user_id = 'u1' and local_date = '2026-10-01'`);
    });

    it("adds health_tokens with a unique digest and a trimmed label", async () => {
      const digest = "a".repeat(64);
      const insert = (values: { digest?: string; label?: string }) =>
        database.db.execute(sql`
        insert into health_tokens (user_id, token_digest, label, start_date, auth_epoch)
        values ('u1', ${values.digest ?? digest}, ${values.label ?? "iPhone"}, '2026-10-01', 2)`);
      await insert({});
      await expect(insert({})).rejects.toThrow();
      await expect(insert({ digest: "not-a-digest" })).rejects.toThrow();
      await expect(insert({ digest: "b".repeat(64), label: " iPhone" })).rejects.toThrow();
      await expect(insert({ digest: "b".repeat(64), label: "" })).rejects.toThrow();
      expect(
        await rows(
          database,
          sql`select label, auth_epoch::int as auth_epoch, last_used_at, revoked_at from health_tokens`,
        ),
      ).toEqual([{ label: "iPhone", auth_epoch: 2, last_used_at: null, revoked_at: null }]);
    });
  },
);
