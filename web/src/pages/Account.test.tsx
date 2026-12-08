import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppToken, Grant, Passkey } from "../api/contract.ts";
import { browser } from "../lib/browser.ts";
import { GOALS } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { ACCOUNT, renderApp } from "../test/render.tsx";
import { mockWebAuthn } from "../test/webauthn.ts";

const PASSKEYS: Passkey[] = [
  { id: "p1", name: null, created_at: "2026-10-26T10:00:00Z", device_type: "multiDevice", aaguid: null },
  {
    id: "p2",
    name: "1Password",
    created_at: "2026-10-27T10:00:00Z",
    device_type: "multiDevice",
    aaguid: null,
  },
];

const GRANTS: Grant[] = [
  {
    id: "g1",
    client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    client_name: "Claude",
    scopes: ["macros:read", "macros:write"],
    created_at: "2026-10-26T10:00:00Z",
  },
  {
    id: "g2",
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    client_name: null,
    scopes: ["macros:read"],
    created_at: "2026-10-27T10:00:00Z",
  },
];

const APP_TOKENS: AppToken[] = [
  {
    id: "a1",
    device_name: "Jordan's iPhone",
    created_at: "2026-12-01T10:00:00Z",
    last_used_at: null,
  },
];

const ASSERTION = { id: "assertion", type: "public-key" };
const DEVICE_LINK = {
  url: "https://macros.test/link#code=device-code",
  expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
};

function accountRoutes(overrides = {}) {
  return mockFetch({
    "GET /api/account": json(ACCOUNT),
    "GET /api/account/passkeys": json({ passkeys: PASSKEYS }),
    "GET /api/account/grants": json({ grants: GRANTS }),
    "GET /api/account/app-tokens": json({ app_tokens: APP_TOKENS }),
    "POST /api/account/step-up": json({ options: { challenge: "s1" } }),
    "GET /api/goals": json(GOALS),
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
    expect(await screen.findByText("Synced passkey")).toBeInTheDocument();
    expect(screen.getByText("Added 26 October 2026")).toBeInTheDocument();
    const apps = within(screen.getByRole("region", { name: "Connected apps" }));
    expect(apps.getByText(/^Read and write · Connected/)).toBeInTheDocument();
    expect(apps.getByText("Claude Code")).toBeInTheDocument();
    expect(apps.getByText(/^Read only · Connected/)).toBeInTheDocument();
  });

  it("credits the food data sources with their licence links", async () => {
    accountRoutes();
    renderApp("/account");

    const sources = within(await screen.findByRole("region", { name: "Data sources" }));
    expect(sources.getByRole("link", { name: "CC BY-NC-SA 4.0 licence" })).toHaveAttribute(
      "href",
      "https://creativecommons.org/licenses/by-nc-sa/4.0/",
    );
    expect(sources.getByRole("link", { name: "Open Database License" })).toBeInTheDocument();
    expect(sources.getByText(/Quadram Institute Bioscience/)).toBeInTheDocument();
  });

  it("shows the time zone and last use when the server sends them", async () => {
    accountRoutes({
      "GET /api/account": json({
        user_id: "u1",
        display_name: "Jordan",
        role: "admin",
        time_zone: "Europe/Dublin",
      }),
      "GET /api/account/passkeys": json({
        passkeys: [{ ...PASSKEYS[1], last_used_at: new Date().toISOString() }],
      }),
    });
    renderApp("/account");

    expect(await screen.findByText("Jordan · Time zone Europe/Dublin")).toBeInTheDocument();
    expect(await screen.findByText(/Added 27 October 2026 · used/)).toBeInTheDocument();
  });

  it("removes a passkey with the assertion as step_up, bound to that passkey", async () => {
    let passkeys = PASSKEYS;
    const fetch = accountRoutes({
      "GET /api/account/passkeys": () => json({ passkeys }),
      "POST /api/account/passkeys/p2/remove": () => {
        passkeys = PASSKEYS.slice(0, 1);
        return json({ removed: true });
      },
    });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Remove 1Password, added 27 October 2026" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Removed 1Password.");
    expect(fetch.find("POST", "/api/account/step-up")[0]?.body).toEqual({
      action: "passkey.remove",
      target: "p2",
    });
    expect(webauthn.get).toHaveBeenCalledWith({
      publicKey: { parsed: "request", options: { challenge: "s1" } },
    });
    expect(fetch.find("POST", "/api/account/passkeys/p2/remove")[0]?.body).toEqual({ step_up: ASSERTION });
    expect(screen.getByRole("heading", { name: "Passkeys" })).toHaveFocus();
    await waitFor(() => expect(screen.queryByText("1Password")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Remove Synced passkey/ })).toBeDisabled();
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

  it("explains a step-up that the server refuses", async () => {
    accountRoutes({ "POST /api/account/passkeys/p2/remove": json({ error: "step_up_failed" }, 403) });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: /Remove 1Password/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "macros did not accept the passkey confirmation",
    );
  });

  it("adds a passkey by creating a device link and opening it in this tab", async () => {
    const assign = vi.spyOn(browser, "assign").mockImplementation(() => {});
    const fetch = accountRoutes({ "POST /api/account/device-links": json(DEVICE_LINK, 201) });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Add a passkey" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith(DEVICE_LINK.url));
    expect(fetch.find("POST", "/api/account/step-up")[0]?.body).toEqual({ action: "device_link.create" });
    expect(fetch.find("POST", "/api/account/device-links")[0]?.body).toEqual({ step_up: ASSERTION });
    expect(screen.queryByText(DEVICE_LINK.url)).not.toBeInTheDocument();
  });

  it("shows a device link for another device once", async () => {
    accountRoutes({ "POST /api/account/device-links": json(DEVICE_LINK, 201) });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Link a device" }));

    expect(await screen.findByText(DEVICE_LINK.url)).toBeInTheDocument();
    expect(screen.getByText(/Device link, expires in 10 minutes/)).toBeInTheDocument();
  });

  it("disconnects an app with a step-up bound to its grant", async () => {
    const fetch = accountRoutes({ "POST /api/account/grants/g1/revoke": json({ revoked: true }) });
    const { user } = renderApp("/account");

    await user.click(
      await screen.findByRole("button", { name: "Disconnect Claude, connected 26 October 2026" }),
    );

    expect(await screen.findByRole("status")).toHaveTextContent("Disconnected Claude.");
    expect(screen.getByRole("heading", { name: "Connected apps" })).toHaveFocus();
    expect(fetch.find("POST", "/api/account/step-up")[0]?.body).toEqual({
      action: "grant.revoke",
      target: "g1",
    });
    expect(fetch.find("POST", "/api/account/grants/g1/revoke")[0]?.body).toEqual({ step_up: ASSERTION });
  });

  it("lists the iPhone app with its device name", async () => {
    accountRoutes();
    renderApp("/account");

    const apps = within(await screen.findByRole("region", { name: "Connected apps" }));
    expect(await apps.findByText("iPhone app")).toBeInTheDocument();
    expect(apps.getByText("Jordan's iPhone · Linked 1 December 2026")).toBeInTheDocument();
  });

  it("disconnects the iPhone app with a step-up bound to its token", async () => {
    const fetch = accountRoutes({ "POST /api/account/app-tokens/a1/revoke": json({ revoked: true }) });
    const { user } = renderApp("/account");

    await user.click(
      await screen.findByRole("button", {
        name: "Disconnect the iPhone app on Jordan's iPhone, linked 1 December 2026",
      }),
    );

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Disconnected the iPhone app on Jordan's iPhone.",
    );
    expect(fetch.find("POST", "/api/account/step-up")[0]?.body).toEqual({
      action: "app_token.revoke",
      target: "a1",
    });
    expect(fetch.find("POST", "/api/account/app-tokens/a1/revoke")[0]?.body).toEqual({ step_up: ASSERTION });
  });

  it("exports after a step-up and downloads the file", async () => {
    // jsdom has no object URLs.
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:export"), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const fetch = accountRoutes({
      "POST /api/account/export": new Response("{}", {
        headers: { "content-disposition": 'attachment; filename="macros.json"' },
      }),
    });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Export JSON" }));

    expect(await screen.findByText("Export downloaded.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/account/step-up")[0]?.body).toEqual({ action: "export" });
    expect(fetch.find("POST", "/api/account/export")[0]?.body).toEqual({
      format: "json",
      step_up: ASSERTION,
    });
    expect(click).toHaveBeenCalledOnce();
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("macros.json");
  });

  it("signs out and returns to sign-in", async () => {
    const fetch = accountRoutes({ "POST /sign-out": json({ success: true }) });
    const { user } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: "Sign out" }));

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(fetch.find("POST", "/sign-out")).toHaveLength(1);
  });

  it("sends a signed-out or stale session to sign-in", async () => {
    accountRoutes({ "GET /api/account": json({ error: "unauthenticated" }, 401) });
    const { router } = renderApp("/account");

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ next: "/account" });
  });

  it("sends the user to sign-in when the session ends while the page is open", async () => {
    const fetch = accountRoutes({
      "POST /api/account/step-up": json({ error: "unauthenticated" }, 401),
    });
    const { user, router } = renderApp("/account");

    await user.click(await screen.findByRole("button", { name: /Remove 1Password/ }));

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ next: "/account" });
    expect(fetch.find("POST", "/api/account/passkeys/p2/remove")).toHaveLength(0);
  });
});
