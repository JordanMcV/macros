import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { browser } from "../lib/browser.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp, SESSION } from "../test/render.tsx";
import { mockWebAuthn } from "../test/webauthn.ts";

const OAUTH_QUERY =
  "response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fmcp-oauth-client-metadata&scope=macros%3Aread&exp=1761700000&sig=abc";

describe("sign-in page", () => {
  it("signs in with a passkey and continues the OAuth request", async () => {
    const webauthn = mockWebAuthn();
    const assign = vi.spyOn(browser, "assign").mockImplementation(() => {});
    const fetch = mockFetch({
      "GET /passkey/generate-authenticate-options": json({ challenge: "c1", rpId: "macros.test" }),
      "POST /passkey/verify-authentication": json({ redirect: true, url: "/consent?x=1&sig=abc" }),
    });
    const { user } = renderApp(`/sign-in?${OAUTH_QUERY}`);

    expect(await screen.findByRole("note")).toHaveTextContent("Claude wants to connect");
    await user.click(screen.getByRole("button", { name: "Sign in with a passkey" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/consent?x=1&sig=abc"));
    expect(webauthn.get).toHaveBeenCalledWith({
      publicKey: { parsed: "request", options: { challenge: "c1", rpId: "macros.test" } },
    });
    const [verify] = fetch.find("POST", "/passkey/verify-authentication");
    expect(verify?.body).toEqual({
      response: { id: "assertion", type: "public-key" },
      oauth_query: new URLSearchParams(OAUTH_QUERY).toString(),
    });
  });

  it("shows no banner without an OAuth request and goes to the next page after sign-in", async () => {
    mockWebAuthn();
    let signedIn = false;
    mockFetch({
      "GET /get-session": () => json(signedIn ? SESSION : null),
      "GET /passkey/generate-authenticate-options": json({ challenge: "c1" }),
      "POST /passkey/verify-authentication": () => {
        signedIn = true;
        return json(SESSION);
      },
      "GET /api/account/me": json({ id: "u1", name: "Jordan", role: "member", timeZone: "Europe/Dublin" }),
      "GET /api/account/passkeys": json({ passkeys: [] }),
      "GET /api/account/connected-apps": json({ apps: [] }),
    });
    const { user, router } = renderApp("/account");

    await screen.findByRole("heading", { name: "Sign in" });
    expect(router.state.location.search).toEqual({ next: "/account" });
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("heading", { name: "Account" })).toBeInTheDocument();
  });

  it("explains a closed passkey prompt", async () => {
    const webauthn = mockWebAuthn();
    webauthn.get.mockImplementation(webauthn.cancel);
    mockFetch({ "GET /passkey/generate-authenticate-options": json({ challenge: "c1" }) });
    const { user } = renderApp("/sign-in");

    await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The passkey prompt closed before sign-in finished. Try again.",
    );
  });

  it("explains a passkey that the server does not accept", async () => {
    mockWebAuthn();
    mockFetch({
      "GET /passkey/generate-authenticate-options": json({ challenge: "c1" }),
      "POST /passkey/verify-authentication": json(
        { code: "PASSKEY_NOT_FOUND", message: "Passkey not found" },
        401,
      ),
    });
    const { user } = renderApp("/sign-in");

    await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("macros did not accept this passkey.");
  });

  it("ignores a next path that leaves the site", async () => {
    mockWebAuthn();
    mockFetch({
      "GET /get-session": json(SESSION),
      "GET /passkey/generate-authenticate-options": json({ challenge: "c1" }),
      "POST /passkey/verify-authentication": json(SESSION),
      "GET /api/account/me": json({ id: "u1", name: "Jordan", role: "member", timeZone: "Europe/Dublin" }),
      "GET /api/account/passkeys": json({ passkeys: [] }),
      "GET /api/account/connected-apps": json({ apps: [] }),
    });
    const { user, router } = renderApp("/sign-in?next=%2F%2Fevil.example");

    await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    await screen.findByRole("heading", { name: "Account" });
    expect(router.state.location.pathname).toBe("/account");
  });
});
