import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.ts";
import { retryUnit } from "../src/sync/commands.ts";
import { pinnedConnection } from "../src/sync/connection.ts";
import { testDatabaseKind } from "./database.ts";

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

  it("refuses an admin command while the worker holds the source lock", async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const container = await new PostgreSqlContainer("postgres:17").start();
    const { pool, db } = createDb(container.getConnectionUri());
    try {
      const worker = await pinnedConnection(container.getConnectionUri())();
      expect(await worker.tryLock("off")).toBe(true);
      expect(await retryUnit(db, "off", "u1")).toEqual({
        ok: false,
        message: "The worker is running off now. Try again in a minute.",
      });
      await worker.destroy();
      // The lock is free again, so the command gets as far as the missing unit.
      expect(await retryUnit(db, "off", "u1")).toEqual({ ok: false, message: "off has no unit u1." });
    } finally {
      await pool.end();
      await container.stop();
    }
  }, 180_000);
});
