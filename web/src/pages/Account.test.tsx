import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectedApp, Passkey } from "../api/contract.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp, SESSION } from "../test/render.tsx";
import { mockWebAuthn } from "../test/webauthn.ts";

const PASSKEYS: Passkey[] = [
  { id: "p1", name: "iCloud Keychain", createdAt: "2026-10-26T10:00:00Z", lastUsedAt: null },
  { id: "p2", name: "1Password", createdAt: "2026-10-27T10:00:00Z", lastUsedAt: null },
];

const APPS: ConnectedApp[] = [
  {
    grantId: "g1",
    clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    name: "Claude",
    scopes: ["macros:read", "macros:write"],
    connectedAt: "2026-10-26T10:00:00Z",
    lastUsedAt: null,
  },
  {
    grantId: "g2",
    clientId: "https://claude.ai/oauth/claude-code-client-metadata",
    name: null,
    scopes: ["macros:read"],
    connectedAt: "2026-10-27T10:00:00Z",
    lastUsedAt: null,
  },
];

const stepUpRoutes = {
  "POST /api/account/step-up/options": json({ token: "step-token", options: { challenge: "s1" } }),
  "POST /api/account/step-up/verify": json({ stepUp: "grant-1" }),
};

function accountRoutes(overrides = {}) {
  return mockFetch({
    "GET /get-session": json(SESSION),
    "GET /api/account/me": json({ id: "u1", name: "Jordan", role: "admin", timeZone: "Europe/Dublin" }),
    "GET /api/account/passkeys": json({ passkeys: PASSKEYS }),
    "GET /api/account/connected-apps": json({ apps: APPS }),
    ...stepUpRoutes,
    ...overrides,
  });
}

describe("account page", () => {
  let webauthn: ReturnType<typeof mockWebAuthn>;
  beforeEach(() => {
    webauthn = mockWebAuthn();
  });

  it("lists passkeys and connected apps with their access", async () => {
    accountRoutes();
    renderApp("/account");

    expect(await screen.findByText("Jordan · Time zone Europe/Dublin")).toBeInTheDocument();
    expect(await screen.findByText("iCloud Keychain")).toBeInTheDocument();
    expect(screen.getByText("Added 26 October 2026 · not used yet")).toBeInTheDocument();
    const apps = within(screen.getByRole("region", { name: "Connected apps" }));
    expect(apps.getByText("Read and write")).toBeInTheDocument();
    expect(apps.getByText("Claude Code")).toBeInTheDocument();
    expect(apps.getByText("Read only")).toBeInTheDocument();
  });

  it("removes a passkey after a step-up bound to that passkey", async () => {
    let passkeys = PASSKEYS;
    const fetch = accountRoutes({
      "GET /api/account/passkeys": () => json({ passkeys }),
      "POST /api/account/passkeys/p2/remove": () => {
        passkeys = PASSKEYS.slice(0, 1);
        return { status: 204 };
      },
    });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Remove 1Password, added 27 October 2026" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Removed 1Password.");
    expect(fetch.find("POST", "/api/account/step-up/options")[0]?.body).toEqual({
      action: "passkey.remove",
      target: "p2",
    });
    expect(webauthn.get).toHaveBeenCalledWith({
      publicKey: { parsed: "request", options: { challenge: "s1" } },
    });
    expect(fetch.find("POST", "/api/account/step-up/verify")[0]?.body).toEqual({
      token: "step-token",
      response: { id: "assertion", type: "public-key" },
    });
    expect(fetch.find("POST", "/api/account/passkeys/p2/remove")[0]?.body).toEqual({ stepUp: "grant-1" });
    await waitFor(() => expect(screen.queryByText("1Password")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Remove iCloud Keychain/ })).toBeDisabled();
  });

  it("changes nothing when the step-up prompt closes", async () => {
    webauthn.get.mockImplementation(webauthn.cancel);
    const fetch = accountRoutes();
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: /Remove 1Password/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The passkey prompt closed, so nothing changed.",
    );
    expect(fetch.find("POST", "/api/account/passkeys/p2/remove")).toHaveLength(0);
  });

  it("adds a passkey with a step-up first", async () => {
    const fetch = accountRoutes({
      "POST /api/account/passkeys/options": json({ token: "reg-token", options: { challenge: "r1" } }),
      "POST /api/account/passkeys/verify": json({ passkey: PASSKEYS[0] }),
    });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Add a passkey" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Passkey added.");
    expect(fetch.find("POST", "/api/account/step-up/options")[0]?.body).toEqual({ action: "passkey.add" });
    expect(fetch.find("POST", "/api/account/passkeys/options")[0]?.body).toEqual({ stepUp: "grant-1" });
    expect(fetch.find("POST", "/api/account/passkeys/verify")[0]?.body).toEqual({
      token: "reg-token",
      response: { id: "attestation", type: "public-key" },
    });
  });

  it("shows a device link once", async () => {
    accountRoutes({
      "POST /api/account/device-links": json({
        url: "https://macros.test/link#code=device-code",
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      }),
    });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Link a device" }));

    expect(await screen.findByText("https://macros.test/link#code=device-code")).toBeInTheDocument();
    expect(screen.getByText(/Device link, expires in 10 minutes/)).toBeInTheDocument();
  });

  it("disconnects an app with a step-up bound to its grant", async () => {
    const fetch = accountRoutes({ "POST /api/account/connected-apps/g1/revoke": { status: 204 } });
    const { user } = renderApp("/account");

    await user.click(
      await screen.findByRole("button", { name: "Disconnect Claude, connected 26 October 2026" }),
    );

    expect(await screen.findByRole("status")).toHaveTextContent("Disconnected Claude.");
    expect(fetch.find("POST", "/api/account/step-up/options")[0]?.body).toEqual({
      action: "grant.revoke",
      target: "g1",
    });
    expect(fetch.find("POST", "/api/account/connected-apps/g1/revoke")[0]?.body).toEqual({
      stepUp: "grant-1",
    });
  });

  it("exports after a step-up and downloads the file", async () => {
    const createObjectURL = vi.fn(() => "blob:export");
    // jsdom has no object URLs.
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const fetch = accountRoutes({
      "POST /api/account/export": new Response("{}", {
        headers: { "content-disposition": 'attachment; filename="macros.json"' },
      }),
    });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Export JSON" }));

    expect(await screen.findByText("Export downloaded.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/account/step-up/options")[0]?.body).toEqual({ action: "export" });
    expect(fetch.find("POST", "/api/account/export")[0]?.body).toEqual({ stepUp: "grant-1", format: "json" });
    expect(click).toHaveBeenCalledOnce();
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("macros.json");
  });

  it("signs out and returns to sign-in", async () => {
    let signedIn = true;
    const fetch = accountRoutes({
      "GET /get-session": () => json(signedIn ? SESSION : null),
      "POST /sign-out": () => {
        signedIn = false;
        return json({ success: true });
      },
    });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Sign out" }));

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(fetch.find("POST", "/sign-out")).toHaveLength(1);
  });

  it("sends a signed-out user to sign-in", async () => {
    accountRoutes({ "GET /get-session": json(null) });
    const { router } = renderApp("/account");

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ next: "/account" });
  });
});
