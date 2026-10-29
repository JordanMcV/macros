import { migrate } from "drizzle-orm/node-postgres/migrator";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.ts";
import { retryUnit, skipUnit } from "../src/sync/commands.ts";
import { pinnedConnection } from "../src/sync/connection.ts";
import { syncStoreFor } from "../src/sync/store.ts";
import { migrationsFolder, testDatabaseKind } from "./database.ts";

// Two real sessions are needed for lock contention, so this runs on Postgres only.
describe.skipIf(testDatabaseKind !== "postgres")("pinned connections (postgres)", () => {
  it("lets one session hold a source lock, and frees it when that session is destroyed", async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const container = await new PostgreSqlContainer("postgres:17").start();
    try {
      const connect = pinnedConnection(container.getConnectionUri());
      const first = await connect();
      const second = await connect();
      expect(await first.tryLock("off")).toBe(true);
      expect(await second.tryLock("off")).toBe(false);
      expect(await second.tryLock("cofid")).toBe(true);
      await first.destroy();
      expect(first.signal.aborted).toBe(true);
      expect(await second.tryLock("off")).toBe(true);
      await second.destroy();
    } finally {
      await container.stop();
    }
  }, 180_000);

  it("refuses retry and skip while the worker holds the source lock, and changes nothing", async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const container = await new PostgreSqlContainer("postgres:17").start();
    const { pool, db } = createDb(container.getConnectionUri());
    try {
      await migrate(db, { migrationsFolder });
      const store = syncStoreFor(db);
      await store.ensureSource("off");
      await store.plan("off", [{ unit_id: "u1", cursor: "c1" }]);
      await store.finish((await store.unit("off", "u1")) ?? required(), "quarantined", {
        attempts: 8,
        lastError: "HTTP 404",
      });
      const before = await store.unit("off", "u1");
      const sourceBefore = await store.source("off");

      const worker = await pinnedConnection(container.getConnectionUri())();
      expect(await worker.tryLock("off")).toBe(true);
      const busy = { ok: false, message: "The worker is running off now. Try again in a minute." };
      expect(await retryUnit(db, "off", "u1")).toEqual(busy);
      expect(await skipUnit(db, "off", "u1", "Corrupt file")).toEqual(busy);
      expect(await store.unit("off", "u1")).toEqual(before);
      expect(await store.source("off")).toEqual(sourceBefore);

      await worker.destroy();
      expect(await retryUnit(db, "off", "u1")).toEqual({
        ok: true,
        message: "off u1 will run on the next tick.",
      });
      expect(await store.unit("off", "u1")).toMatchObject({ status: "pending", attempts: 0 });
    } finally {
      await pool.end();
      await container.stop();
    }
  }, 180_000);
});

function required(): never {
  throw new Error("Missing test row");
}
