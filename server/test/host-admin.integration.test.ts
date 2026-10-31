import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostAdminCommand } from "../src/accounts/host-admin.ts";
import { accountLinks, auditEvents, oauthGrants, session, userProfiles } from "../src/db/schema.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testConfig } from "./env.ts";
import { authorize, exchangeCode, fixtureMetadataFetch, redeemLink, seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

describe.skipIf(!testDatabaseKind)(`macros invite and macros user (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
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
      config: testConfig(),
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
});
