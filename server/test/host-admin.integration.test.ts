import { localDate } from "@macros/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { disableUser, enableUser } from "../src/accounts/admin.ts";
import { hostAdminCommand } from "../src/accounts/host-admin.ts";
import {
  accountLinks,
  auditEvents,
  healthTokens,
  oauthGrants,
  session,
  userProfiles,
} from "../src/db/schema.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testConfig } from "./env.ts";
import { authorize, exchangeCode, fixtureMetadataFetch, redeemLink, seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

// The deployed default: the admin API is off, and the host commands are the only admin tool.
const ADMIN_OFF = { ADMIN_ENABLED: "false" };

describe.skipIf(!testDatabaseKind)(`macros invite and macros user (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, ADMIN_OFF, {
      fetchClientMetadataResource: fixtureMetadataFetch().fetch,
    });
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  const run = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await hostAdminCommand(args, {
      db: database.db,
      config: testConfig(ADMIN_OFF),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out, err };
  };
  const profileOf = async (userId: string) =>
    (await database.db.select().from(userProfiles).where(eq(userProfiles.userId, userId)))[0];
  const auditOf = (userId: string) =>
    database.db.select().from(auditEvents).where(eq(auditEvents.userId, userId));

  describe("the last-admin guard", () => {
    it("refuses to disable the only active admin, and allows it while another admin is active", async () => {
      const first = await seedUser(database.db, { name: "Owner", role: "admin" });
      expect(await run("user", "disable", "Owner")).toMatchObject({
        code: 1,
        err: ["Owner is the last active admin. macros keeps at least one active admin."],
      });
      expect((await profileOf(first.userId))?.disabledAt).toBeNull();
      expect(await auditOf(first.userId)).toHaveLength(0);

      const second = await seedUser(database.db, { name: "Second", role: "admin" });
      expect((await run("user", "disable", first.userId)).code).toBe(0);
      expect((await run("user", "disable", second.userId)).code).toBe(1);
      expect((await profileOf(second.userId))?.disabledAt).toBeNull();
      expect((await run("user", "enable", first.userId)).code).toBe(0);
    });
  });

  it("runs with the admin API off, where a signed-in admin gets 404", async () => {
    const { authenticator } = await seedUser(database.db, { name: "Signed In", role: "admin" });
    const admin = stack.admin();
    expect((await signIn(admin, authenticator)).status).toBe(200);
    expect((await admin.json("/api/account")).status).toBe(200);
    expect((await admin.json("/api/admin/users")).status).toBe(404);
    expect((await admin.json("/api/admin/invites", { name: "Web" })).status).toBe(404);
    expect((await run("user", "list")).code).toBe(0);
  });

  describe("macros invite", () => {
    it("prints a link that creates the member, with no issuer and a host audit event", async () => {
      const result = await run("invite", "Pat");
      expect(result.code).toBe(0);
      expect(result.out[0]).toMatch(/^Invite for Pat, valid until \d{4}-\d{2}-\d{2}T.*Z:$/);
      expect(result.out[1]).toMatch(/^https:\/\/macros\.test\/link#code=/);
      const [link] = await database.db
        .select()
        .from(accountLinks)
        .where(and(eq(accountLinks.inviteeName, "Pat"), isNull(accountLinks.consumedAt)));
      expect(link).toMatchObject({ kind: "invite", issuedBy: null });
      const [event] = await database.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.kind, "account.invite_issued"));
      expect(event).toMatchObject({ actorId: null, meta: { link_id: link?.id, via: "host" } });

      const redeemed = await redeemLink(stack.browser(), result.out[1] ?? "");
      expect(redeemed.status, JSON.stringify(redeemed.body)).toBe(200);
      const [profile] = await database.db
        .select()
        .from(userProfiles)
        .where(eq(userProfiles.displayName, "Pat"));
      expect(profile).toMatchObject({ role: "member", disabledAt: null });
    });

    it.each([[], ["invite"], ["invite", "Pat", "Lee"], ["invite", "  "], ["invite", "x".repeat(101)]])(
      "exits 64 for %j and issues nothing",
      async (...args) => {
        const before = (await database.db.select().from(accountLinks)).length;
        expect((await run(...args)).code).toBe(64);
        expect(await database.db.select().from(accountLinks)).toHaveLength(before);
      },
    );
  });

  describe("macros user", () => {
    it("lists each user's id, role, status, and display name", async () => {
      const { userId } = await seedUser(database.db, { name: "Listed" });
      await database.db
        .update(userProfiles)
        .set({ disabledAt: new Date() })
        .where(eq(userProfiles.userId, userId));
      const { code, out } = await run("user", "list");
      expect(code).toBe(0);
      expect(out).toContain(`${userId}  member  disabled  Listed`);
      expect(out.some((line) => /^\S+ {2}admin {3}active {4}Owner$/.test(line))).toBe(true);
    });

    it("disable ends sessions and grants, moves the epoch, and records a host audit event", async () => {
      const { userId, authenticator } = await seedUser(database.db, { name: "Rae" });
      const browser = stack.browser();
      expect((await signIn(browser, authenticator)).status).toBe(200);
      expect((await exchangeCode(browser, await authorize(browser, authenticator))).status).toBe(200);
      const epoch = (await profileOf(userId))?.authEpoch ?? -1;

      expect(await run("user", "disable", "rae")).toMatchObject({ code: 0, err: [] });
      const profile = await profileOf(userId);
      expect(profile?.disabledAt).not.toBeNull();
      expect(profile?.authEpoch).toBe(epoch + 1);
      expect(await database.db.select().from(session).where(eq(session.userId, userId))).toHaveLength(0);
      const grants = await database.db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId));
      expect(grants.length).toBeGreaterThan(0);
      expect(grants.every((grant) => grant.revokedReason === "suspended")).toBe(true);
      expect((await browser.json("/api/account")).status).toBe(401);
      expect((await signIn(stack.browser(), authenticator)).status).not.toBe(200);
      const disabled = (await auditOf(userId)).find((event) => event.kind === "account.disabled");
      expect(disabled).toMatchObject({ actorId: null, meta: { via: "host" } });

      expect(await run("user", "disable", userId)).toMatchObject({
        code: 0,
        out: ["Rae is already disabled."],
      });
      expect((await auditOf(userId)).filter((event) => event.kind === "account.disabled")).toHaveLength(1);
    });

    it("enable lets the user sign in again and records a host audit event", async () => {
      const { userId, authenticator } = await seedUser(database.db, { name: "Kit" });
      expect((await run("user", "disable", userId)).code).toBe(0);
      expect(await run("user", "enable", userId)).toMatchObject({ code: 0, err: [] });
      expect((await profileOf(userId))?.disabledAt).toBeNull();
      expect((await signIn(stack.browser(), authenticator)).status).toBe(200);
      const enabled = (await auditOf(userId)).find((event) => event.kind === "account.enabled");
      expect(enabled).toMatchObject({ actorId: null, meta: { via: "host" } });
      expect(await run("user", "enable", "Kit")).toMatchObject({ code: 0, out: ["Kit is already enabled."] });
    });

    it("refuses a name that matches several users, or none, and lists the matches", async () => {
      const upper = await seedUser(database.db, { name: "Twin" });
      const lower = await seedUser(database.db, { name: "twin" });
      expect(await run("user", "disable", "Twin")).toMatchObject({
        code: 1,
        err: [
          '"Twin" matches several users; use the user id.',
          `  ${upper.userId}  Twin`,
          `  ${lower.userId}  twin`,
        ],
      });
      expect((await profileOf(upper.userId))?.disabledAt).toBeNull();
      expect((await profileOf(lower.userId))?.disabledAt).toBeNull();
      expect(await run("user", "enable", "Nobody")).toMatchObject({
        code: 1,
        err: ['No user matches "Nobody".'],
      });
      // The name is compared as text, not as a LIKE pattern.
      expect((await run("user", "disable", "Ra_")).code).toBe(1);
    });

    it.each([
      ["user"],
      ["user", "list", "extra"],
      ["user", "disable"],
      ["user", "disable", " "],
      ["user", "enable", "a", "b"],
      ["user", "remove", "a"],
      ["users", "list"],
    ])("exits 64 for %j", async (...args) => {
      expect((await run(...args)).code).toBe(64);
    });
  });

  describe("macros health-token", () => {
    const claimTest = async (token: string) =>
      (
        await stack.publicApp.request(
          "/api/health-export/claim",
          {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify({ test: true }),
          },
          { incoming: { socket: { remoteAddress: "198.18.7.1" } } },
        )
      ).status;

    it("prints a working token once, stores only its digest, and records a host audit event", async () => {
      const { userId } = await seedUser(database.db, { name: "Health One" });
      // A live token carries the profile's current epoch, not the default.
      await database.db.update(userProfiles).set({ authEpoch: 4 }).where(eq(userProfiles.userId, userId));
      const created = await run("health-token", "create", "health one", "Phone", "2026-01-05");
      expect(created).toMatchObject({ code: 0, err: [] });
      expect(created.out[0]).toBe('Health export token for Health One, "Phone", from 2026-01-05:');
      const token = created.out[1] ?? "";
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await claimTest(token)).toBe(200);

      const [row] = await database.db.select().from(healthTokens).where(eq(healthTokens.userId, userId));
      expect(row).toMatchObject({ label: "Phone", startDate: "2026-01-05", revokedAt: null, authEpoch: 4 });
      expect(row?.tokenDigest).not.toBe(token);
      const events = await auditOf(userId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: "account.health_token_created", actorId: null });
      expect(events[0]?.meta).toEqual({
        health_export_id: row?.id,
        label: "Phone",
        start_date: "2026-01-05",
        via: "host",
      });

      const listed = await run("health-token", "list", userId);
      expect(listed.code).toBe(0);
      expect(listed.out).toEqual([`${row?.id}  from 2026-01-05  never used  Phone`]);
      expect(listed.out.join("\n")).not.toContain(token);
    });

    it("starts at today in the user's time zone by default, and refuses a later date", async () => {
      await seedUser(database.db, { name: "Health Two" });
      const created = await run("health-token", "create", "Health Two", "Phone");
      expect(created.code).toBe(0);
      expect(created.out[0]).toContain(`from ${localDate(new Date(), "Europe/London")}:`);
      expect(await run("health-token", "create", "Health Two", "Phone", "2999-01-01")).toMatchObject({
        code: 1,
        err: ["The start date cannot be after today in the user's time zone."],
      });
    });

    it("revokes a token, after which the shortcut gets 401", async () => {
      const { userId } = await seedUser(database.db, { name: "Health Three" });
      const token = (await run("health-token", "create", userId, "Phone")).out[1] ?? "";
      const [row] = await database.db.select().from(healthTokens).where(eq(healthTokens.userId, userId));
      expect(await run("health-token", "revoke", userId, row?.id ?? "")).toMatchObject({ code: 0 });
      expect(await claimTest(token)).toBe(401);
      expect(await run("health-token", "list", userId)).toMatchObject({
        out: ["Health Three has no live Health export tokens."],
      });
      expect(await run("health-token", "revoke", userId, row?.id ?? "")).toMatchObject({
        code: 1,
        err: [`Health Three has no live token ${row?.id}.`],
      });
      expect((await run("health-token", "revoke", userId, "not-an-id")).code).toBe(1);
      const kinds = (await auditOf(userId)).map((event) => [event.kind, event.actorId, event.meta]);
      expect(kinds).toContainEqual([
        "account.health_token_revoked",
        null,
        { health_export_id: row?.id, via: "host" },
      ]);
    });

    it("refuses a disabled user, a fourth live token, and another user's token", async () => {
      const { userId } = await seedUser(database.db, { name: "Health Four" });
      const other = await seedUser(database.db, { name: "Health Five" });
      for (const label of ["a", "b", "c"]) {
        expect((await run("health-token", "create", userId, label)).code).toBe(0);
      }
      expect(await run("health-token", "create", userId, "d")).toMatchObject({
        code: 1,
        err: ["Health Four already has 3 live tokens. Revoke one first."],
      });
      const [row] = await database.db.select().from(healthTokens).where(eq(healthTokens.userId, userId));
      expect((await run("health-token", "revoke", other.userId, row?.id ?? "")).code).toBe(1);
      expect((await run("health-token", "list", userId)).out).toHaveLength(3);

      expect((await run("user", "disable", other.userId)).code).toBe(0);
      expect(await run("health-token", "create", other.userId, "Phone")).toMatchObject({
        code: 1,
        err: ["Health Five is disabled. Enable the user first."],
      });
    });

    it.each([
      ["health-token"],
      ["health-token", "create", "Sam"],
      ["health-token", "create", "Sam", " "],
      ["health-token", "create", "Sam", "Phone", "2026-02-30"],
      ["health-token", "create", "Sam", "Phone", "0000-01-01"],
      ["health-token", "create", "Sam", "Phone", "2026-01-01", "extra"],
      ["health-token", "list"],
      ["health-token", "list", " "],
      ["health-token", "revoke", "Sam"],
      ["health-token", "rotate", "Sam"],
    ])("exits 64 for %j", async (...args) => {
      expect((await run(...args)).code).toBe(64);
    });
  });
});

// Real contention needs two connections, which PGlite does not have, so this runs on Postgres only.
// A transaction holds both admin rows while two host commands start on other connections. Both wait,
// and the release lets them race.
describe.skipIf(testDatabaseKind !== "postgres")("host commands under contention (postgres)", () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 180_000);
  afterAll(() => database?.close());

  const waiting = async (count: number) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await database.db.execute(
        sql`select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
      );
      if (((result as unknown as { rows: Array<{ waiting: number }> }).rows[0]?.waiting ?? 0) >= count)
        return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Fewer than ${count} sessions waited on the held rows`);
  };

  // Holds both rows, starts the actions, waits until both block, then releases them together.
  async function race<T>(userIds: string[], actions: (() => Promise<T>)[]) {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready = () => {};
    const holding = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const holder = database.db.transaction(async (tx) => {
      await tx.select().from(userProfiles).where(inArray(userProfiles.userId, userIds)).for("update");
      ready();
      await released;
    });
    await holding;
    const results = actions.map((action) => action());
    await waiting(actions.length);
    release();
    await holder;
    return Promise.all(results);
  }

  const activeAdmins = async () =>
    (
      await database.db
        .select()
        .from(userProfiles)
        .where(and(eq(userProfiles.role, "admin"), isNull(userProfiles.disabledAt)))
    ).length;

  it("lets exactly one of two simultaneous disables of the only two admins succeed", async () => {
    const first = await seedUser(database.db, { name: "First", role: "admin" });
    const second = await seedUser(database.db, { name: "Second", role: "admin" });
    const results = await race(
      [first.userId, second.userId],
      [
        () => disableUser(database.db, "host", first.userId),
        () => disableUser(database.db, "host", second.userId),
      ],
    );
    expect([...results].sort()).toEqual(["disabled", "last_admin"]);
    expect(await activeAdmins()).toBe(1);
  });

  it("creates at most 3 live Health export tokens when two creates race", async () => {
    const { userId } = await seedUser(database.db, { name: "Racer" });
    const create = (label: string) =>
      hostAdminCommand(["health-token", "create", userId, label], {
        db: database.db,
        config: testConfig(ADMIN_OFF),
        out: () => {},
        err: () => {},
      });
    expect(await create("a")).toBe(0);
    expect(await create("b")).toBe(0);
    const codes = await race([userId], [() => create("c"), () => create("d")]);
    expect(codes.sort()).toEqual([0, 1]);
    const [{ live } = { live: 0 }] = await database.db
      .select({ live: sql<number>`count(*)::int` })
      .from(healthTokens)
      .where(and(eq(healthTokens.userId, userId), isNull(healthTokens.revokedAt)));
    expect(live).toBe(3);
  });

  it("keeps an active admin when one admin is enabled while the other is disabled", async () => {
    const [disabled, active] = await database.db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.role, "admin"))
      .orderBy(sql`${userProfiles.disabledAt} is null`);
    if (!disabled?.disabledAt || !active || active.disabledAt) throw new Error("expected one disabled admin");
    const [enabled, disabledResult] = await race(
      [disabled.userId, active.userId],
      [
        () => enableUser(database.db, "host", disabled.userId),
        () => disableUser(database.db, "host", active.userId),
      ],
    );
    expect(enabled).toBe("enabled");
    expect(["disabled", "last_admin"]).toContain(disabledResult);
    expect(await activeAdmins()).toBe(disabledResult === "disabled" ? 1 : 2);
  });
});
