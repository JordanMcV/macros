import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "../lib/browser.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { ACCOUNT, renderApp } from "../test/render.tsx";
import { mockWebAuthn } from "../test/webauthn.ts";

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const PATH = `/app/link?challenge=${CHALLENGE}&state=s-1`;
const REDIRECT = "macros-app://link?code=c0de&state=s-1";

describe("app link page", () => {
  let webauthn: ReturnType<typeof mockWebAuthn>;
  beforeEach(() => {
    webauthn = mockWebAuthn();
  });

  it("issues a code after a step-up and hands it to the app", async () => {
    const assign = vi.spyOn(browser, "assign").mockImplementation(() => {});
    const fetch = mockFetch({
      "GET /api/account": json(ACCOUNT),
      "POST /api/account/step-up": json({ options: { challenge: "s1" } }),
      "POST /api/app/link-codes": json({ redirect: REDIRECT }, 201),
    });
    const { user } = renderApp(PATH);

    expect(await screen.findByRole("heading", { name: "Link the iPhone app" })).toBeInTheDocument();
    expect(await screen.findByText("Signed in as Jordan.")).toBeInTheDocument();
    expect(screen.getByText(/Continue only if you started this from the macros app/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Link iPhone" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith(REDIRECT));
    expect(fetch.find("POST", "/api/account/step-up")[0]?.body).toEqual({ action: "app_link.create" });
    expect(fetch.find("POST", "/api/app/link-codes")[0]?.body).toEqual({
      challenge: CHALLENGE,
      state: "s-1",
      step_up: { id: "assertion", type: "public-key" },
    });
    expect(screen.getByRole("button", { name: "Link iPhone" })).toBeDisabled();
  });

  it("says when the user already has 3 linked iPhones", async () => {
    mockFetch({
      "GET /api/account": json(ACCOUNT),
      "POST /api/account/step-up": json({ options: { challenge: "s1" } }),
      "POST /api/app/link-codes": json({ error: "app_token_limit" }, 409),
    });
    const { user } = renderApp(PATH);

    await user.click(await screen.findByRole("button", { name: "Link iPhone" }));

    expect(await screen.findByText(/You already have 3 linked iPhones/)).toBeInTheDocument();
  });

  it("issues nothing when the passkey prompt closes", async () => {
    webauthn.get.mockImplementation(webauthn.cancel);
    const fetch = mockFetch({
      "GET /api/account": json(ACCOUNT),
      "POST /api/account/step-up": json({ options: { challenge: "s1" } }),
    });
    const { user } = renderApp(PATH);

    await user.click(await screen.findByRole("button", { name: "Link iPhone" }));

    expect(await screen.findByText(/The passkey prompt closed/)).toBeInTheDocument();
    expect(fetch.find("POST", "/api/app/link-codes")).toHaveLength(0);
  });

  it.each([
    ["no challenge", "/app/link?state=s-1"],
    ["a short challenge", "/app/link?challenge=abc&state=s-1"],
    ["no state", `/app/link?challenge=${CHALLENGE}`],
  ])("explains an incomplete link with %s", async (_, path) => {
    mockFetch({ "GET /api/account": json(ACCOUNT) });
    renderApp(path);

    expect(await screen.findByRole("heading", { name: "This link is incomplete" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Link iPhone" })).not.toBeInTheDocument();
  });

  it("sends a signed-out user to sign-in, and back here afterwards", async () => {
    mockFetch({
      "GET /api/account": json({ error: "unauthenticated" }, 401),
      "GET /get-session": json(null),
    });
    renderApp(PATH);

    await screen.findByRole("heading", { name: /Sign in/ });
    expect(window.location.search).toContain(encodeURIComponent("/app/link?challenge="));
  });
});
