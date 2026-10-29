import { describe, expect, it } from "vitest";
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
});
