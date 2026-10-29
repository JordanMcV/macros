# Migrations

Drizzle SQL migrations, applied in journal order by the one-shot `migrate` service (SDD 15).

- Until the first real deploy, a migration that no database outside tests has applied may be edited in
  place. 0008 was edited this way to run on a populated database.
- From the first real deploy on, migrations are immutable. A change always goes in a new file, made with
  `pnpm --filter @macros/server db:generate` (or `drizzle-kit generate --custom` for hand-written SQL).
- Every migration must apply to a populated database: add columns nullable, backfill, then tighten.
  `test/migrations.integration.test.ts` checks this against rows written by an earlier release.
- Migrations stay backward compatible with the previous release: expand first, contract in a later
  release.
