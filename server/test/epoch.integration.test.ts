import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueDeviceLink } from "../src/accounts/account.ts";
import { hostRecoveryLink } from "../src/accounts/host-recovery.ts";
import { stepUpScope, withStepUp } from "../src/accounts/step-up.ts";
import type { GrantPause } from "../src/auth/grants.ts";
import { auditEvents, oauthGrants, session, userProfiles } from "../src/db/schema.ts";
import type { SessionUser } from "../src/http/session.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testConfig } from "./env.ts";
import {
  authorize,
  exchangeCode,
  fixtureMetadataFetch,
  jwtClaims,
  redeemLink,
  refresh,
  seedUser,
  signIn,
  stepUp,
} from "./flows.ts";
import { callTool } from "./mcp-client.ts";
import { type Stack, startStack } from "./stack.ts";

// Codex review of 7d0483b..6a2d3a2, H1 to H3: work that started before a recovery or a suspension
// and finishes after it must be dead on arrival. Each schedule is forced with a pause seam.
describe.skipIf(!testDatabaseKind)(`auth epoch races (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let paused: Stack;
  const grantGate = gate<Parameters<GrantPause>[0]>();
  const sessionGate = gate<"session">();

  beforeAll(async () => {
    database = await startTestDatabase();
    const metadata = fixtureMetadataFetch();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: metadata.fetch });
    paused = await startStack(
      database.db,
      {},
      {
        fetchClientMetadataResource: metadata.fetch,
        grantPause: grantGate.pause,
        sessionPause: () => sessionGate.pause("session"),
      },
    );
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await paused?.close();
    await database?.close();
  });

  async function recover(userId: string) {
    const link = await hostRecoveryLink(database.db, testConfig(), userId);
    if (!link.ok) throw new Error("recovery link not issued");
    const redeemed = await redeemLink(stack.browser(), link.url);
    expect(redeemed.status).toBe(200);
    return redeemed.authenticator;
  }

  const suspend = (userId: string) =>
    stack.deps.db.transaction(async (tx) => {
      const { bumpEpoch } = await import("../src/auth/epoch.ts");
      await tx.update(userProfiles).set({ disabledAt: new Date() }).where(eq(userProfiles.userId, userId));
      await bumpEpoch(tx, userId);
      await tx.delete(session).where(eq(session.userId, userId));
    });

  const profileOf = async (userId: string) =>
    (await database.db.select().from(userProfiles).where(eq(userProfiles.userId, userId)))[0];

  describe("H2: a sign-in racing recovery or suspension", () => {
    for (const event of ["recovery", "suspension"] as const) {
      it(`gets no usable session when ${event} lands between the assertion and the session`, async () => {
        const { userId, authenticator } = await seedUser(database.db);
        const browser = paused.browser();
        const options = await browser.json("/passkey/generate-authenticate-options");
        const held = sessionGate.arm("session");
        const pending = browser.json("/passkey/verify-authentication", {
          response: authenticator.get(options.body),
        });
        await held.reached;
        if (event === "recovery") await recover(userId);
        else await suspend(userId);
        held.release();
        expect((await pending).status).not.toBe(200);
        if (event === "suspension") {
          await database.db
            .update(userProfiles)
            .set({ disabledAt: null })
            .where(eq(userProfiles.userId, userId));
        }
        expect((await browser.json("/api/account")).status).toBe(401);
        expect(await database.db.select().from(session).where(eq(session.userId, userId))).toHaveLength(0);
      });
    }

    it("treats a session from an older epoch as signed out everywhere", async () => {
      const { userId, authenticator } = await seedUser(database.db);
      const browser = stack.browser();
      expect((await signIn(browser, authenticator)).status).toBe(200);
      // A session row that survived somehow, under the epoch before a suspension cycle.
      await database.db.update(userProfiles).set({ authEpoch: 1 }).where(eq(userProfiles.userId, userId));
      expect((await browser.json("/api/account")).status).toBe(401);
      expect((await browser.json("/get-session")).body).toBeNull();
      expect(await database.db.select().from(session).where(eq(session.userId, userId))).toHaveLength(0);
    });
  });

  describe("H3: a code exchange racing recovery", () => {
    it("creates no usable grant when recovery lands before the grant insert", async () => {
      const browser = paused.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const grant = await authorize(browser, authenticator, { scope: "macros:read macros:write" });
      const held = grantGate.arm("before-insert");
      const pending = exchangeCode(browser, grant);
      await held.reached;
      await recover(userId);
      held.release();
      const result = await pending;
      if (result.status === 200) {
        expect((await callTool(stack.mcpUrl, result.body.access_token)).status).toBe(401);
        const [row] = await database.db
          .select()
          .from(oauthGrants)
          .where(eq(oauthGrants.id, jwtClaims(result.body.access_token).gid));
        expect(row?.authEpoch).not.toBe((await profileOf(userId))?.authEpoch);
      } else {
        expect(result.body.error).toBe("invalid_grant");
      }
    });

    it("refuses refresh for a grant whose epoch is behind, even if it was never marked revoked", async () => {
      const browser = stack.browser();
      const { userId, authenticator } = await seedUser(database.db);
      const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
      await database.db.update(userProfiles).set({ authEpoch: 7 }).where(eq(userProfiles.userId, userId));
      expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(401);
      expect((await refresh(browser, tokens.body.refresh_token)).body.error).toBe("invalid_grant");
    });
  });

  describe("H1: a step-up action racing recovery", () => {
    async function staleRequest() {
      const { userId, authenticator } = await seedUser(database.db);
      const browser = stack.browser();
      expect((await signIn(browser, authenticator)).status).toBe(200);
      const assertion = await stepUp(browser, authenticator, "device_link.create");
      const me = (await browser.json("/api/account")).body;
      const [row] = await database.db.select().from(session).where(eq(session.userId, userId));
      const user: SessionUser = {
        id: userId,
        sessionId: row?.id ?? "",
        displayName: me.display_name,
        timeZone: me.time_zone,
        role: me.role,
        authEpoch: (await profileOf(userId))?.authEpoch ?? 0,
        appTokenId: null,
      };
      return { userId, user, assertion };
    }

    const issueAfter = (user: SessionUser, assertion: unknown) =>
      withStepUp(stack.deps, user, stepUpScope("device_link.create"), assertion, (tx, profile) =>
        issueDeviceLink(tx, stack.deps.config, user.id, profile.authEpoch),
      );

    it("refuses a device link whose request was authenticated before recovery", async () => {
      const { userId, user, assertion } = await staleRequest();
      await recover(userId);
      await expect(issueAfter(user, assertion)).rejects.toMatchObject({ code: "step_up_failed" });
    });

    it("refuses it after a suspension, where the credential still exists", async () => {
      const { userId, user, assertion } = await staleRequest();
      await suspend(userId);
      await database.db.update(userProfiles).set({ disabledAt: null }).where(eq(userProfiles.userId, userId));
      await expect(issueAfter(user, assertion)).rejects.toMatchObject({ code: "step_up_failed" });
    });

    it("reruns the whole step-up transaction when its action hits a deadlock", async () => {
      const { userId, user, assertion } = await staleRequest();
      let attempts = 0;
      const link = await withStepUp(
        stack.deps,
        user,
        stepUpScope("device_link.create"),
        assertion,
        (tx, profile) => {
          attempts++;
          if (attempts === 1) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
          return issueDeviceLink(tx, stack.deps.config, user.id, profile.authEpoch);
        },
      );
      expect(attempts).toBe(2);
      expect(link.url).toBeTruthy();
      const stepUps = await database.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.kind, "account.step_up"), eq(auditEvents.userId, userId)));
      expect(stepUps).toHaveLength(1);
    });

    it("refuses to redeem a device link issued under an older epoch", async () => {
      const { userId } = await seedUser(database.db);
      const before = (await profileOf(userId))?.authEpoch ?? 0;
      const link = await issueDeviceLink(database.db, testConfig(), userId, before);
      await database.db
        .update(userProfiles)
        .set({ authEpoch: before + 1 })
        .where(eq(userProfiles.userId, userId));
      expect((await redeemLink(stack.browser(), link.url)).body.error).toBe("invalid_link");
    });
  });
});

// Holds one request at a named point until the test releases it.
function gate<Point extends string>() {
  let armed: { point: Point; reached: () => void; release: Promise<void> } | undefined;
  return {
    async pause(point: Point) {
      if (armed?.point !== point) return;
      const current = armed;
      armed = undefined;
      current.reached();
      await current.release;
    },
    arm(point: Point) {
      let reached: () => void = () => {};
      let release: () => void = () => {};
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      const releasePromise = new Promise<void>((resolve) => (release = resolve));
      armed = { point, reached, release: releasePromise };
      return { reached: reachedPromise, release };
    },
  };
}
