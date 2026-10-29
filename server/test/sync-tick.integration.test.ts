import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  advisoryLocks,
  SYNC_LOCK_KEYS,
  type SyncConnection,
  UnknownSyncSource,
} from "../src/sync/connection.ts";
import { runTick, type SourceRunner } from "../src/sync/tick.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

// A connection double that records what the tick did with it.
function fakeConnection(overrides: Partial<SyncConnection> = {}) {
  const controller = new AbortController();
  const calls: string[] = [];
  const connection: SyncConnection = {
    db: {} as SyncConnection["db"],
    signal: controller.signal,
    tryLock: vi.fn(async (source: string) => {
      calls.push(`lock:${source}`);
      return true;
    }),
    unlock: vi.fn(async (source: string) => {
      calls.push(`unlock:${source}`);
    }),
    destroy: vi.fn(async () => {
      calls.push("destroy");
      controller.abort();
    }),
    ...overrides,
  };
  return { connection, calls };
}

const runner = (source: string, run: SourceRunner["run"] = async () => {}): SourceRunner => ({ source, run });
const live = () => new AbortController().signal;

describe("runTick", () => {
  it("runs each source under its lock on its own connection, and always destroys the connection", async () => {
    const made: string[][] = [];
    const ran: string[] = [];
    await runTick({
      connect: async () => {
        const fake = fakeConnection();
        made.push(fake.calls);
        return fake.connection;
      },
      runners: [
        runner("off", async () => void ran.push("off")),
        runner("cofid", async () => void ran.push("cofid")),
      ],
      stopping: live(),
    });
    expect(ran).toEqual(["off", "cofid"]);
    expect(made).toEqual([
      ["lock:off", "unlock:off", "destroy"],
      ["lock:cofid", "unlock:cofid", "destroy"],
    ]);
  });

  it("skips a source another worker holds, without running it", async () => {
    const run = vi.fn(async () => {});
    const fake = fakeConnection({ tryLock: vi.fn(async () => false) });
    await runTick({ connect: async () => fake.connection, runners: [runner("off", run)], stopping: live() });
    expect(run).not.toHaveBeenCalled();
    expect(fake.connection.unlock).not.toHaveBeenCalled();
    expect(fake.connection.destroy).toHaveBeenCalled();
  });

  it("releases the lock and destroys the connection when a run fails, then goes on", async () => {
    const fake = fakeConnection();
    const second = vi.fn(async () => {});
    await runTick({
      connect: async () => fake.connection,
      runners: [
        runner("off", async () => {
          throw new Error("parse failed");
        }),
        runner("cofid", second),
      ],
      stopping: live(),
    });
    expect(fake.calls.slice(0, 3)).toEqual(["lock:off", "unlock:off", "destroy"]);
    expect(second).toHaveBeenCalled();
  });

  it("destroys the connection when the unlock fails", async () => {
    const fake = fakeConnection({
      unlock: vi.fn(async () => {
        throw new Error("connection terminated");
      }),
    });
    await runTick({ connect: async () => fake.connection, runners: [runner("off")], stopping: live() });
    expect(fake.connection.destroy).toHaveBeenCalled();
  });

  it("goes on to the next source when one cannot connect", async () => {
    const second = vi.fn(async () => {});
    let attempt = 0;
    await runTick({
      connect: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("ECONNREFUSED");
        }
        return fakeConnection().connection;
      },
      runners: [runner("off"), runner("cofid", second)],
      stopping: live(),
    });
    expect(second).toHaveBeenCalled();
  });

  it("starts no source once stopping", async () => {
    const connect = vi.fn(async () => fakeConnection().connection);
    const stop = new AbortController();
    stop.abort();
    await runTick({ connect, runners: [runner("off")], stopping: stop.signal });
    expect(connect).not.toHaveBeenCalled();
  });
});

describe.skipIf(!testDatabaseKind)(`advisory locks (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());

  it("takes and releases a per-source lock", async () => {
    const locks = advisoryLocks(database.db);
    expect(await locks.tryLock("off")).toBe(true);
    await locks.unlock("off");
    expect(await locks.tryLock("cofid")).toBe(true);
    await locks.unlock("cofid");
  });

  it("uses a fixed, unique key per registered source, and refuses any other source", async () => {
    const keys = Object.values(SYNC_LOCK_KEYS);
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.keys(SYNC_LOCK_KEYS).sort()).toEqual(["cofid", "off"]);
    const locks = advisoryLocks(database.db);
    await expect(locks.tryLock("other")).rejects.toBeInstanceOf(UnknownSyncSource);
    await expect(locks.tryLock("toString")).rejects.toBeInstanceOf(UnknownSyncSource);
    expect(await locks.tryLock("off")).toBe(true);
    const held = (await database.db.execute(
      sql`select objid::bigint as key from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`,
    )) as unknown as { rows: Array<{ key: string | number }> };
    expect(held.rows.map((row) => Number(row.key))).toEqual([SYNC_LOCK_KEYS.off]);
    await locks.unlock("off");
  });
});
