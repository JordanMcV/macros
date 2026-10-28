import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/app.ts";
import { createAuth } from "../src/auth/auth.ts";
import { accountLinks, passkey, user, userProfiles } from "../src/db/schema.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { depsFor } from "./deps.ts";
import { testConfig } from "./env.ts";

describe.skipIf(!testDatabaseKind)(`schema part 1 (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const userId = randomUUID();

  beforeAll(async () => {
    database = await startTestDatabase();
    await database.db
      .insert(user)
      .values({ id: userId, name: "Sam", email: `${userId}@users.macros.invalid` });
  }, 120_000);
  afterAll(() => database?.close());

  it("enables pg_trgm", async () => {
    const result = await database.db.execute(sql`select similarity('porridge oats', 'porridge') as score`);
    expect(Number((result as { rows: { score: number }[] }).rows[0]?.score)).toBeGreaterThan(0.5);
  });

  it("stores the full unsigned 32-bit passkey counter", async () => {
    const values = {
      userId,
      publicKey: "pk",
      deviceType: "singleDevice",
      backedUp: false,
      counter: 2 ** 32 - 1,
    };
    await database.db.insert(passkey).values({ ...values, id: randomUUID(), credentialID: "cred-1" });
    const [row] = await database.db.select().from(passkey);
    expect(row?.counter).toBe(2 ** 32 - 1);
    await expect(
      database.db.insert(passkey).values({ ...values, id: randomUUID(), credentialID: "cred-1" }),
    ).rejects.toThrow();
  });

  it("enforces the profile role and the link target rules", async () => {
    await expect(
      database.db.execute(
        sql`insert into user_profiles (user_id, display_name, time_zone, role) values (${userId}, 'Sam', 'UTC', 'owner')`,
      ),
    ).rejects.toThrow();
    await database.db.insert(userProfiles).values({ userId, displayName: "Sam", timeZone: "UTC" });
    const link = { codeHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000) };
    await expect(
      database.db.insert(accountLinks).values({ ...link, kind: "invite", targetUserId: userId }),
    ).rejects.toThrow();
    await expect(database.db.insert(accountLinks).values({ ...link, kind: "device" })).rejects.toThrow();
    await database.db.insert(accountLinks).values({ ...link, kind: "device", targetUserId: userId });
  });

  it("matches the schema Better Auth expects", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const auth = createAuth(testConfig(), database.db);
      const res = await auth.handler(new Request("https://macros.test/jwks"));
      expect(res.status).toBe(200);
      expect(errors.mock.calls.flat().join(" ")).not.toMatch(/schema mismatch/i);
    } finally {
      errors.mockRestore();
    }
  });
});

describe.skipIf(!testDatabaseKind)(`readiness (${testDatabaseKind})`, () => {
  it("answers /readyz with 200 when the database answers", async () => {
    const database = await startTestDatabase();
    try {
      const app = createAdminApp(depsFor(database.db));
      expect(await (await app.request("/readyz")).json()).toEqual({ status: "ready" });
    } finally {
      await database.close();
    }
  }, 120_000);
});
