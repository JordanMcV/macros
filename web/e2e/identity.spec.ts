import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { E2E, launcherStateFile } from "./env.ts";

// Plan step 1.12, UI part: the identity flows in a real browser, against the real server and the
// built SPA. Each "device" is its own browser context with its own virtual authenticator (CDP
// WebAuthn domain), so a passkey exists only where the test created it. The tests share one server
// and one database, and each builds on the one before.

interface LauncherState {
  bootstrapLink?: string;
  database?: string;
  skip?: string;
}

let state: LauncherState;

test.describe.configure({ mode: "serial" });

// The launcher writes this before it starts listening, so it is current once the tests run.
test.beforeAll(() => {
  state = JSON.parse(readFileSync(launcherStateFile(), "utf8")) as LauncherState;
  test.skip(!!state.skip, state.skip ?? "");
});

interface Device {
  context: BrowserContext;
  page: Page;
}

async function newDevice(browser: Browser): Promise<Device> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  // A platform authenticator that stores discoverable credentials and verifies the user at once.
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { context, page };
}

async function createPasskey(page: Page) {
  await page.getByRole("button", { name: "Create passkey" }).click();
  await expect(page.getByRole("heading", { name: "Passkey created" })).toBeVisible();
}

// Sign-in lands on today's diary; the account page shows who is signed in.
async function expectSignedInAs(page: Page, origin: string, name: string) {
  await expect(page.getByRole("region", { name: "Day summary" })).toBeVisible();
  await page.goto(`${origin}/account`);
  await expect(page.getByText(`${name} · Time zone Europe/Dublin`)).toBeVisible();
}

async function signIn(page: Page) {
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
}

const issuedLink = (page: Page) => page.locator(".issued-link code").innerText();

let admin: Device;
let member: Device;
let secondDevice: Device;

test.afterAll(async () => {
  for (const device of [admin, member, secondDevice]) await device?.context.close();
});

test("bootstraps the first admin on the admin listener", async ({ browser }) => {
  expect(state.bootstrapLink).toMatch(new RegExp(`^${E2E.adminOrigin}/link#code=`));
  admin = await newDevice(browser);
  const { page } = admin;

  await page.goto(state.bootstrapLink as string);
  await expect(page.getByRole("heading", { name: "Set up macros" })).toBeVisible();
  expect(page.url()).toBe(`${E2E.adminOrigin}/link`);
  await createPasskey(page);
  await page.getByRole("link", { name: "Sign in" }).click();
  await signIn(page);

  await expectSignedInAs(page, E2E.adminOrigin, "Administrator");
  await page.goto(`${E2E.adminOrigin}/admin`);
  await expect(page.getByRole("row", { name: /Administrator\s+Admin/ })).toBeVisible();
  // Names in the activity list come from the audit rows' user ids.
  await expect(page.getByText("Administrator set up macros")).toBeVisible();
});

test("keeps the admin pages and API off the public listener", async () => {
  const { request } = admin.context;
  for (const path of ["/admin", "/admin/invites", "/admin/audit", "/api/admin/users"]) {
    const response = await request.get(`${E2E.publicOrigin}${path}`);
    expect(response.status(), path).toBe(404);
  }
  expect((await request.get(`${E2E.adminOrigin}/api/admin/users`)).status()).toBe(200);
});

test("invites a member, who redeems the invite and signs in", async ({ browser }) => {
  const { page } = admin;
  await page.goto(`${E2E.adminOrigin}/admin`);
  await page.getByRole("button", { name: "Create invite" }).click();
  await page.getByLabel("Name *").fill("Sam");
  await page.getByRole("button", { name: "Create invite" }).click();
  const inviteLink = await issuedLink(page);
  expect(inviteLink).toMatch(new RegExp(`^${E2E.publicOrigin}/link#code=`));

  member = await newDevice(browser);
  await member.page.goto(inviteLink);
  await expect(member.page.getByRole("heading", { name: "Join the household diary" })).toBeVisible();
  await expect(member.page.getByText("Administrator invited you.")).toBeVisible();
  await createPasskey(member.page);
  await member.page.getByRole("link", { name: "Sign in" }).click();
  await signIn(member.page);

  await expectSignedInAs(member.page, E2E.publicOrigin, "Sam");
});

test("links a second device after a step-up", async ({ browser }) => {
  const { page } = member;
  await page.getByRole("button", { name: "Link a device" }).click();
  const deviceLink = await issuedLink(page);
  expect(deviceLink).toMatch(new RegExp(`^${E2E.publicOrigin}/link#code=`));

  secondDevice = await newDevice(browser);
  await secondDevice.page.goto(deviceLink);
  await expect(secondDevice.page.getByRole("heading", { name: "Add a passkey" })).toBeVisible();
  await createPasskey(secondDevice.page);
  // The new device has no session yet, so Account sends it to sign-in with its own passkey.
  await secondDevice.page.getByRole("link", { name: "Back to Account" }).click();
  await signIn(secondDevice.page);
  await expect(secondDevice.page.getByText("Sam · Time zone Europe/Dublin")).toBeVisible();

  await page.reload();
  await expect(page.getByRole("button", { name: /^Remove / })).toHaveCount(2);
});

test("removes a passkey after a step-up, and refuses to remove the last one", async () => {
  const { page } = member;
  await page
    .getByRole("button", { name: /^Remove / })
    .last()
    .click();
  await expect(page.getByRole("status")).toContainText("Removed");
  await expect(page.getByRole("button", { name: /^Remove / })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /^Remove / })).toBeDisabled();

  // The page disables the button. The server must refuse on its own, even with a valid step-up.
  const refusals = await page.evaluate(async () => {
    const post = (path: string, body: unknown) =>
      fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const { passkeys } = await (await fetch("/api/account/passkeys")).json();
    const id = passkeys[0].id as string;
    const withoutStepUp = await post(`/api/account/passkeys/${id}/remove`, {});
    const { options } = await (
      await post("/api/account/step-up", { action: "passkey.remove", target: id })
    ).json();
    const credential = (await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    })) as PublicKeyCredential;
    const last = await post(`/api/account/passkeys/${id}/remove`, { step_up: credential.toJSON() });
    return [
      { status: withoutStepUp.status, body: await withoutStepUp.json() },
      { status: last.status, body: await last.json() },
    ];
  });
  expect(refusals).toEqual([
    { status: 403, body: { error: "step_up_required" } },
    { status: 409, body: { error: "last_passkey" } },
  ]);
});

test("connects Claude through sign-in and consent, then disconnects it", async ({ playwright }) => {
  const { page } = member;
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

  // Claude's side of the flow: PKCE, and a callback page that only records the code.
  const verifier = randomBytes(32).toString("base64url");
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  await page.route("https://claude.ai/**", (route) => route.fulfill({ status: 200, body: "callback" }));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "macros:read macros:write offline_access",
    state: "e2e-state",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${E2E.publicOrigin}/mcp`,
  });

  await page.goto(`${E2E.publicOrigin}/oauth2/authorize?${authorize}`);
  await expect(page.getByRole("note")).toContainText("Claude wants to connect");
  await signIn(page);

  await expect(page.getByRole("heading", { name: "Connect Claude to your diary" })).toBeVisible();
  await expect(page.getByText("Signed in as Sam.")).toBeVisible();
  await expect(page.locator(".details")).toContainText("Published byclaude.ai");
  await expect(page.locator(".details")).toContainText("Sends you back toclaude.ai");
  await expect(page.getByText(/Diary data that macros returns to Claude goes to Anthropic/)).toBeVisible();
  await page.getByRole("button", { name: "Approve" }).click();

  await page.waitForURL((url) => url.href.startsWith(redirectUri));
  const callback = new URL(page.url());
  expect(callback.searchParams.get("state")).toBe("e2e-state");
  const code = callback.searchParams.get("code") as string;
  expect(code).toBeTruthy();

  // Claude's servers call the token endpoint without the user's browser cookies.
  const claude = await playwright.request.newContext();
  const tokenRequest = (form: Record<string, string>) =>
    claude.post(`${E2E.publicOrigin}/oauth2/token`, { form: { client_id: clientId, ...form } });
  const exchange = await tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: `${E2E.publicOrigin}/mcp`,
  });
  expect(exchange.status(), await exchange.text()).toBe(200);
  const tokens = await exchange.json();
  expect(tokens.refresh_token).toBeTruthy();

  // A refresh works before the disconnect, so the refusal below comes from the disconnect.
  const refreshWith = (refreshToken: string) =>
    tokenRequest({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      resource: `${E2E.publicOrigin}/mcp`,
    });
  const rotated = await refreshWith(tokens.refresh_token);
  expect(rotated.status(), await rotated.text()).toBe(200);
  const rotatedToken = (await rotated.json()).refresh_token as string;
  expect(rotatedToken).toBeTruthy();
  expect(rotatedToken).not.toBe(tokens.refresh_token);

  await page.goto(`${E2E.publicOrigin}/account`);
  const apps = page.getByRole("region", { name: "Connected apps" });
  await expect(apps.getByText("Read and write")).toBeVisible();
  await apps.getByRole("button", { name: /^Disconnect Claude/ }).click();
  await expect(apps.getByRole("status")).toHaveText("Disconnected Claude.");
  await expect(apps.getByText("No apps are connected.")).toBeVisible();

  const refresh = await refreshWith(rotatedToken);
  expect(refresh.status()).toBe(400);
  expect((await refresh.json()).error).toBe("invalid_grant");
  await claude.dispose();
});
