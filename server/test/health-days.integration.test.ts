import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedFoods } from "./diary-fixtures.ts";
import {
  appRequest,
  authorize,
  exchangeCode,
  fixtureMetadataFetch,
  linkApp,
  seedUser,
  signIn,
} from "./flows.ts";
import { callTool } from "./mcp-client.ts";
import { type Stack, startStack } from "./stack.ts";

const DATE = "2026-05-04";
const ACTIVITY = { active_kcal: 420.5, basal_kcal: 1650, steps: 9876, weight_kg: 72.3 };

describe.skipIf(!testDatabaseKind)(`Apple Health day metrics (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let food: Awaited<ReturnType<typeof seedFoods>>;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
    food = await seedFoods(database.db);
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  async function linked() {
    const { userId, authenticator } = await seedUser(database.db);
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    const { token } = await linkApp(stack.publicApp, browser, authenticator);
    const goal = await browser.json("/api/goals", {
      idempotency_key: idempotencyKey(),
      effective_from: "2026-01-01",
      energy_kcal: 2000,
      protein_g: 120,
      carbohydrate_g: 250,
      fat_g: 70,
    });
    expect(goal.status, JSON.stringify(goal.body)).toBe(200);
    const app = (path: string, init: Parameters<typeof appRequest>[3] = {}) =>
      appRequest(stack.publicApp, token, path, init);
    return { userId, authenticator, browser, token, app };
  }
  const put = (app: Awaited<ReturnType<typeof linked>>["app"], body: unknown, date = DATE) =>
    app(`/api/health/days/${date}`, { method: "PUT", body });
  const setExercise = (app: Awaited<ReturnType<typeof linked>>["app"], exercise_kcal: number) =>
    app("/api/diary/set-day", { body: { idempotency_key: idempotencyKey(), date: DATE, exercise_kcal } });

  it("stores the day's values, and the day read shows them with Health as the exercise source", async () => {
    const { app } = await linked();
    const saved = await put(app, ACTIVITY);
    expect(saved.status).toBe(204);
    const day = (await app(`/api/diary/days/${DATE}`)).body;
    expect(day.activity).toEqual(ACTIVITY);
    expect(day.exercise_kcal).toBeNull();
    expect(day.exercise_source).toBe("health");
    expect(day.remaining.energy_kcal).toMatchObject({ goal: 2000, exercise: 421, remaining: 2421 });
  });

  it("replaces every value on the next upload, so a value Health no longer has becomes null", async () => {
    const { app } = await linked();
    await put(app, ACTIVITY);
    await put(app, { active_kcal: null, basal_kcal: 1600, steps: null, weight_kg: null });
    const day = (await app(`/api/diary/days/${DATE}`)).body;
    expect(day.activity).toEqual({ active_kcal: null, basal_kcal: 1600, steps: null, weight_kg: null });
    expect(day.exercise_source).toBeNull();
    expect(day.remaining.energy_kcal).toMatchObject({ exercise: 0, remaining: 2000 });
  });

  it("lets a manual exercise value win, 0 included", async () => {
    const { app } = await linked();
    await put(app, ACTIVITY);
    for (const manual of [250, 0]) {
      expect((await setExercise(app, manual)).status).toBe(200);
      const day = (await app(`/api/diary/days/${DATE}`)).body;
      expect(day.exercise_source).toBe("manual");
      expect(day.exercise_kcal).toBe(manual);
      expect(day.remaining.energy_kcal).toMatchObject({ exercise: manual, remaining: 2000 + manual });
    }
  });

  it("clears a manual exercise value with null, so the Health value applies again", async () => {
    const { app } = await linked();
    await put(app, ACTIVITY);
    expect((await setExercise(app, 250)).status).toBe(200);
    const cleared = await app("/api/diary/set-day", {
      body: { idempotency_key: idempotencyKey(), date: DATE, exercise_kcal: null },
    });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    const day = (await app(`/api/diary/days/${DATE}`)).body;
    expect(day.exercise_kcal).toBeNull();
    expect(day.exercise_source).toBe("health");
    expect(day.remaining.energy_kcal).toMatchObject({ exercise: 421, remaining: 2421 });
  });

  it("gives null activity and no source for a day without values", async () => {
    const { app } = await linked();
    const day = (await app(`/api/diary/days/${DATE}`)).body;
    expect(day.activity).toBeNull();
    expect(day.exercise_source).toBeNull();
  });

  it("credits Health exercise in a write's remaining, the same as the day read", async () => {
    const { app } = await linked();
    await put(app, ACTIVITY);
    const logged = await app("/api/diary/log-foods", {
      body: {
        idempotency_key: idempotencyKey(),
        date: DATE,
        meal: "lunch",
        items: [{ food_id: food.bread, grams: 100 }],
      },
    });
    expect(logged.status).toBe(200);
    const day = (await app(`/api/diary/days/${DATE}`)).body;
    expect(logged.body.days[0].remaining).toEqual(day.remaining);
    expect(day.remaining.energy_kcal).toMatchObject({ food: 238, exercise: 421, remaining: 2183 });
  });

  it("credits Health exercise in Reports and their adherence", async () => {
    const { app, browser } = await linked();
    await put(app, { ...ACTIVITY, active_kcal: 500 });
    await app("/api/diary/quick-add", {
      body: {
        idempotency_key: idempotencyKey(),
        date: DATE,
        meal: "dinner",
        label: "Pizza",
        energy_kcal: 2300,
      },
    });
    const report = await browser.fetch(`/api/reports?from=${DATE}&to=${DATE}`);
    const body = await report.json();
    expect(body.days[0]).toMatchObject({ exercise_kcal: 500, adherence: "within" });
  });

  it("gives MCP get_day the same activity, source, and remaining as the day read", async () => {
    const { app, browser, authenticator } = await linked();
    await put(app, ACTIVITY);
    const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
    const call = await callTool(stack.mcpUrl, tokens.body.access_token, "get_day", { date: DATE });
    expect(call.status).toBe(200);
    const viaMcp = call.result?.structuredContent as Record<string, unknown>;
    const { health: _, ...web } = (await browser.json(`/api/diary/days/${DATE}`)).body;
    expect(viaMcp).toEqual(web);
    expect(viaMcp.exercise_source).toBe("health");
  });

  it("keeps each user's values to that user", async () => {
    const alice = await linked();
    const bob = await linked();
    await put(alice.app, ACTIVITY);
    expect((await bob.app(`/api/diary/days/${DATE}`)).body.activity).toBeNull();
  });

  it.each([
    ["a negative value", { ...ACTIVITY, steps: -1 }],
    ["a missing value", { active_kcal: 1, basal_kcal: 1, steps: 1 }],
    ["an extra value", { ...ACTIVITY, heart_rate: 60 }],
    ["a string", { ...ACTIVITY, weight_kg: "72" }],
    ["an impossible value", { ...ACTIVITY, active_kcal: 1e9 }],
  ])("refuses %s", async (_, body) => {
    const { app } = await linked();
    expect((await put(app, body)).status).toBe(400);
  });

  it("refuses a bad date", async () => {
    const { app } = await linked();
    for (const date of ["2026-02-30", "0000-01-01"]) {
      expect((await put(app, ACTIVITY, date)).status).toBe(400);
    }
    expect((await put(app, ACTIVITY, "yesterday")).status).toBe(403);
  });

  it("needs a token or a same-origin session", async () => {
    const res = await appRequest(stack.publicApp, undefined, `/api/health/days/${DATE}`, {
      method: "PUT",
      body: ACTIVITY,
    });
    expect(res.body).toEqual({ error: "cross_site_request" });
    const anonymous = await stack.browser().fetch(`/api/health/days/${DATE}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ACTIVITY),
    });
    expect(anonymous.status).toBe(401);
  });
});
