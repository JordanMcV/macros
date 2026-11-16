import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { addDays, localDate } from "@macros/shared";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { E2E, launcherStateFile } from "./env.ts";
import type { DiarySeed } from "./seed.ts";

// Plan M4: the web diary in a real browser against the real server, the built SPA, and the diary
// API. The launcher seeds Dana, a member with a passkey, and two synced foods (seed.ts). The tests
// share Dana's diary and build on each other. The last test reads the same day through the MCP
// get_day tool with an OAuth token, and checks it equals what the web read.

interface LauncherState {
  diary?: DiarySeed;
  skip?: string;
}

let state: LauncherState;
let context: BrowserContext;
let page: Page;
const today = localDate(new Date(), "Europe/Dublin");
const tomorrow = addDays(today, 1);
const day = (date: string) => `${E2E.publicOrigin}/diary/${date}`;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  state = JSON.parse(readFileSync(launcherStateFile(), "utf8")) as LauncherState;
  test.skip(!!state.skip, state.skip ?? "");
  context = await browser.newContext();
  page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  // Dana's seeded passkey, so this device can sign in without an enrolment flow.
  const credential = state.diary?.credential;
  if (!credential) throw new Error("The launcher did not seed the diary user.");
  await cdp.send("WebAuthn.addCredential", {
    authenticatorId,
    credential: { ...credential, isResidentCredential: true, signCount: 0 },
  });
});

test.afterAll(async () => {
  await context?.close();
});

// Claude's access token, from the consent test, for the MCP tests after it.
let accessToken = "";

// One MCP tool call with the real SDK client, which is a server dependency, so it loads from there.
async function mcpCall(name: string, args: Record<string, unknown>) {
  const fromServer = createRequire(new URL("../../server/package.json", import.meta.url));
  const { Client, StreamableHTTPClientTransport } = await import(
    pathToFileURL(fromServer.resolve("@modelcontextprotocol/client")).href
  );
  const client = new Client(
    { name: "macros-e2e", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${E2E.publicOrigin}/mcp`), {
      fetch: (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${accessToken}`);
        return fetch(input, { ...init, headers });
      },
    }),
  );
  try {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

const meal = (name: string) => page.getByRole("region", { name, exact: true });
const toast = () => page.locator(".toast__message");

test("signs in with the passkey and opens today's diary", async () => {
  await page.goto(`${E2E.publicOrigin}/sign-in`);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL(day(today));
  await expect(page.getByRole("region", { name: "Day summary" })).toContainText("No goal for this date.");
});

test("logs a food from search with a serving count", async () => {
  await meal("Lunch").getByRole("link", { name: "Add food to lunch" }).click();
  await page.getByLabel("Search foods").fill("brennans wholemeal");
  await page.getByRole("button", { name: /Wholemeal Bread/ }).click();
  const card = page.getByRole("dialog");
  await expect(card.getByLabel("Serving", { exact: true })).toHaveValue(/serving:/);
  // The stepper moves in half servings: 1 to 1.5 to 2.
  await card.getByRole("button", { name: "More servings" }).click();
  await card.getByRole("button", { name: "More servings" }).click();
  await expect(card.getByRole("spinbutton", { name: "Count" })).toHaveValue("2");
  await expect(card.getByText("192 kcal", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Add to lunch · 192 kcal" }).click();

  await expect(page).toHaveURL(day(today));
  await expect(toast()).toHaveText("Added Wholemeal Bread to lunch.");
  await expect(meal("Lunch").getByRole("button", { name: /Wholemeal Bread/ })).toContainText(
    "2 × 1 slice (40 g) · web",
  );
  await expect(meal("Lunch")).toContainText("192 kcal");
});

test("quick adds to dinner from the meal menu", async () => {
  await page.getByRole("button", { name: "Dinner options" }).click();
  await page.locator(".meal__menu").getByRole("button", { name: "Quick add" }).click();
  await page.getByLabel("Label *").fill("Takeaway curry");
  await page.getByLabel("Energy, kcal *").fill("650");
  await page
    .getByRole("form", { name: "Quick add to dinner" })
    .getByRole("button", { name: "Quick add" })
    .click();

  await expect(toast()).toHaveText("Quick added Takeaway curry to dinner.");
  await expect(meal("Dinner")).toContainText("Quick add · web");
  await expect(meal("Dinner")).toContainText("650 kcal");
});

test("edits a quantity, then undoes and redoes the edit", async () => {
  await meal("Lunch")
    .getByRole("button", { name: /Wholemeal Bread/ })
    .click();
  await page.getByLabel(/^Servings of 1 slice/).fill("3");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(toast()).toHaveText("Updated Wholemeal Bread, Brennans.");
  await expect(meal("Lunch")).toContainText("288 kcal");

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(toast()).toHaveText("Undone.");
  await expect(meal("Lunch")).toContainText("192 kcal");

  await page.getByRole("button", { name: "Redo" }).click();
  await expect(toast()).toHaveText("Redone.");
  await expect(meal("Lunch")).toContainText("288 kcal");
});

test("copies lunch to tomorrow", async () => {
  await page.getByRole("button", { name: "Lunch options" }).click();
  await page.getByRole("button", { name: "Copy to a date" }).click();
  await expect(page.getByLabel("Copy lunch to", { exact: true })).toHaveValue(tomorrow);
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(toast()).toContainText("Copied 1 entry to lunch on");

  await page.getByRole("link", { name: "Next day" }).click();
  await expect(page).toHaveURL(day(tomorrow));
  await expect(meal("Lunch")).toContainText("3 × 1 slice (40 g) · web");
  await page.getByRole("link", { name: "Previous day" }).click();
  await expect(page).toHaveURL(day(today));
});

test("adds water and completes the day", async () => {
  await page.getByRole("button", { name: "+ 250 ml water" }).click();
  await expect(toast()).toHaveText("Water 250 ml.");
  await page.getByRole("button", { name: "Complete diary" }).click();
  await expect(page.getByText("Diary complete", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reopen diary" })).toBeVisible();
});

test("creates a custom food and logs it", async () => {
  await meal("Breakfast").getByRole("link", { name: "Add food to breakfast" }).click();
  await page.getByRole("link", { name: "Create a food" }).click();
  await page.getByLabel("Name *").fill("Granny's soda bread");
  await page.getByLabel("Energy, kcal *").fill("230");
  await page.getByLabel("Protein, g").fill("8");
  await page.getByRole("button", { name: "Create food" }).click();
  await expect(page.getByRole("heading", { name: "Food created" })).toBeVisible();
  await page.getByRole("button", { name: "Add it to breakfast" }).click();

  const card = page.getByRole("dialog");
  await expect(card).toContainText("Granny's soda bread");
  await expect(card.getByLabel("Amount in grams")).toHaveValue("100");
  await card.getByRole("button", { name: "Add to breakfast" }).click();
  await expect(page).toHaveURL(day(today));
  await expect(meal("Breakfast")).toContainText("Granny's soda bread");
  await expect(meal("Breakfast")).toContainText("230 kcal");
});

test("sets a goal and sees what remains", async () => {
  await page.goto(`${E2E.publicOrigin}/goals`);
  await page.getByLabel("Energy, kcal *").fill("2000");
  await page.getByLabel("Protein, g").fill("150");
  await page.getByRole("button", { name: "Save goal" }).click();
  await expect(page.getByText(/^Goal saved, from/)).toBeVisible();

  await page.goto(day(today));
  // 2,000 - (288 + 650 + 230)
  const summary = page.getByRole("region", { name: "Day summary" });
  await expect(summary.locator(".summary__big")).toHaveText("832");
  await expect(summary).toContainText("kcal left");
});

test("reports the last 7 days with today logged and complete", async () => {
  await page.goto(`${E2E.publicOrigin}/reports`);
  const summary = page.getByRole("region", { name: "Period summary" });
  await expect(summary).toContainText("1 logged");
  await expect(summary).toContainText("1 completed");
  await expect(summary).toContainText("6 not logged");
  await expect(summary).toContainText("1,168");
  await page.getByText("Daily values").click();
  const todayRow = page.getByRole("table", { name: "Daily energy" }).getByRole("row").last();
  await expect(todayRow).toContainText("1,168");
  await expect(todayRow).toContainText("at or under goal, complete");
});

test("shows the same day through the MCP get_day tool as on the web", async ({ playwright }) => {
  // Claude's side: PKCE, a stub callback, and a token exchange without the browser's cookies.
  const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const verifier = randomBytes(32).toString("base64url");
  await page.route("https://claude.ai/**", (route) => route.fulfill({ status: 200, body: "callback" }));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "macros:read macros:write offline_access",
    state: "diary",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${E2E.publicOrigin}/mcp`,
  });
  await page.goto(`${E2E.publicOrigin}/oauth2/authorize?${authorize}`);
  await page.getByRole("button", { name: "Approve" }).click();
  await page.waitForURL((url) => url.href.startsWith(redirectUri));
  const code = new URL(page.url()).searchParams.get("code") as string;
  const claude = await playwright.request.newContext();
  const tokens = await claude.post(`${E2E.publicOrigin}/oauth2/token`, {
    form: {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: `${E2E.publicOrigin}/mcp`,
    },
  });
  expect(tokens.status(), await tokens.text()).toBe(200);
  accessToken = (await tokens.json()).access_token as string;
  await claude.dispose();

  const result = await mcpCall("get_day", { date: today });

  const web = await page.request.get(`${E2E.publicOrigin}/api/diary/days/${today}`);
  expect(web.status()).toBe(200);
  // The web day adds the day's Apple Health status; get_day leaves it out by design.
  const { health, ...webDay } = await web.json();
  expect(health).toBeDefined();
  expect(result).toEqual(webDay);
  expect(
    (result as { totals: { nutrients: { energy_kcal: unknown } } }).totals.nutrients.energy_kcal,
  ).toEqual({
    kind: "complete",
    value: 1168,
  });
});

test("logs through MCP with the searched fingerprint, and the web day shows the entry via Claude", async () => {
  const found = (await mcpCall("search_foods", { query: "porridge oats" })) as {
    foods: { food_id: string; name: string; food_revision: string }[];
  };
  const oats = found.foods.find((row) => row.name === "Porridge Oats");
  if (!oats) throw new Error("search_foods did not return the seeded oats");

  const logged = (await mcpCall("log_foods", {
    idempotency_key: `e2e-mcp-${randomBytes(6).toString("hex")}`,
    date: today,
    meal: "snacks",
    items: [{ food_id: oats.food_id, food_revision: oats.food_revision, grams: 40 }],
  })) as { items: { client: string; revision_changed: boolean; nutrients: { energy_kcal: number } }[] };
  expect(logged.items).toEqual([
    expect.objectContaining({
      client: "Claude",
      revision_changed: false,
      nutrients: expect.objectContaining({ energy_kcal: 150 }),
    }),
  ]);

  const mcpDay = (await mcpCall("get_day", { date: today })) as {
    meals: { snacks: { entries: { food_id: string; client: string }[] } };
  };
  expect(mcpDay.meals.snacks.entries).toEqual([
    expect.objectContaining({ food_id: oats.food_id, client: "Claude" }),
  ]);

  await page.goto(day(today));
  const snack = meal("Snacks").getByRole("button", { name: /Porridge Oats/ });
  await expect(snack).toContainText("40 g · via Claude");
  await expect(snack).toContainText("150");
});
