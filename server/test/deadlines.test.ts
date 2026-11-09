import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createEdge, createPublicApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { createDb } from "../src/db/client.ts";
import { TestBrowser } from "./browser.ts";
import { startTestDatabase, testDatabaseKind } from "./database.ts";
import { testConfig, testEnv } from "./env.ts";

describe("database deadlines", () => {
  // Accepts TCP connections and never answers, like a stalled Postgres.
  const sockets: Socket[] = [];
  const stalled = createServer((socket) => void sockets.push(socket));
  let url = "";

  beforeAll(async () => {
    stalled.listen(0, "127.0.0.1");
    await once(stalled, "listening");
    const address = stalled.address();
    url = `postgres://macros:x@127.0.0.1:${typeof address === "object" && address ? address.port : 0}/macros`;
  });
  afterAll(() => {
    for (const socket of sockets) socket.destroy();
    stalled.close();
  });

  it("frees the concurrency slot when a stalled database call hits its deadline", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { pool, db } = createDb(url, { connectionTimeoutMillis: 200 });
      const config = testConfig();
      const app = createPublicApp({
        config,
        db,
        auth: createAuth(config, db),
        edge: createEdge(1),
        jwksUrl: "http://127.0.0.1:1/jwks",
      });
      const started = performance.now();
      // Link redemption reads the database before any session check.
      const lookup = new TestBrowser(app, testEnv.PUBLIC_ORIGIN).json("/api/links/start", { code: "x" });
      expect((await app.request("/healthz")).status).toBe(503);
      expect((await lookup).status).toBe(500);
      expect(performance.now() - started).toBeLessThan(2000);
      expect((await app.request("/healthz")).status).toBe(200);
      await pool.end();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe.skipIf(testDatabaseKind !== "postgres")("statement deadline on Postgres", () => {
  it("cancels a statement that runs past statement_timeout", async () => {
    const database = await startTestDatabase();
    try {
      const started = performance.now();
      await expect(database.db.execute(sql`select pg_sleep(20)`)).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(15_000);
    } finally {
      await database.close();
    }
  }, 120_000);
});
