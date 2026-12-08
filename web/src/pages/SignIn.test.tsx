import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { browser } from "../lib/browser.ts";
import { GOALS, makeDay, TODAY } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { ACCOUNT, renderApp, SESSION } from "../test/render.tsx";
import { mockWebAuthn } from "../test/webauthn.ts";

// Not the encoding URLSearchParams would produce: lower-case escapes, %20 for spaces, and an
// escaped "+" in the signature. The page must forward it byte for byte.
const OAUTH_QUERY =
  "response_type=code&client_id=https%3a%2f%2fclaude.ai%2foauth%2fmcp-oauth-client-metadata&scope=macros%3aread%20offline_access&exp=1761700000&sig=Ab%2bc";

const accountRoutes = {
  "GET /api/account/passkeys": json({
    passkeys: [
      {
        id: "p1",
        name: "1Password",
        created_at: "2026-10-27T10:00:00Z",
        device_type: "multiDevice",
        aaguid: null,
      },
    ],
  }),
  "GET /api/account/grants": json({ grants: [] }),
  "GET /api/account/app-tokens": json({ app_tokens: [] }),
  "GET /api/goals": json(GOALS),
};

describe("sign-in page", () => {
  it("signs in with a passkey and forwards the signed query exactly as it arrived", async () => {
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
      publicKey: {
        parsed: "request",
        options: { challenge: "c1", rpId: "macros.test", userVerification: "required" },
      },
    });
    const [verify] = fetch.find("POST", "/passkey/verify-authentication");
    expect(verify?.body).toEqual({
      response: { id: "assertion", type: "public-key" },
      oauth_query: OAUTH_QUERY,
    });
  });

  it("goes to the next page after sign-in, shows its content, and focuses its heading", async () => {
    mockWebAuthn();
    let signedIn = false;
    mockFetch({
      "GET /api/account": () => (signedIn ? json(ACCOUNT) : json({ error: "unauthenticated" }, 401)),
      "GET /passkey/generate-authenticate-options": json({ challenge: "c1" }),
      "POST /passkey/verify-authentication": () => {
        signedIn = true;
        return json(SESSION);
      },
      ...accountRoutes,
    });
    const { user, router } = renderApp("/account");

    await screen.findByRole("heading", { name: "Sign in" });
    expect(router.state.location.search).toEqual({ next: "/account" });
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign in with a passkey" }));

    const heading = await screen.findByRole("heading", { name: "Account" });
    expect(await screen.findByText("1Password")).toBeInTheDocument();
    await waitFor(() => expect(heading).toHaveFocus());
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

  it("tells a browser without every WebAuthn method that it cannot use passkeys", async () => {
    mockWebAuthn({ withoutToJSON: true });
    mockFetch({ "GET /passkey/generate-authenticate-options": json({ challenge: "c1" }) });
    const { user } = renderApp("/sign-in");

    await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("This browser cannot use passkeys.");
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
      "GET /api/account": json(ACCOUNT),
      "GET /passkey/generate-authenticate-options": json({ challenge: "c1" }),
      "POST /passkey/verify-authentication": json(SESSION),
      ...accountRoutes,
      "GET /api/diary/days/*": json(makeDay(TODAY)),
    });
    const { user, router } = renderApp("/sign-in?next=%2F%2Fevil.example");

    await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    // The default destination: the diary for today.
    expect(await screen.findByRole("region", { name: "Day summary" })).toBeInTheDocument();
    expect(router.state.location.pathname).toMatch(/^\/diary\/\d{4}-\d{2}-\d{2}$/);
  });
});
