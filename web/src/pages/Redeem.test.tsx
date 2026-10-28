import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { LinkStartResponse } from "../api/contract.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";
import { mockWebAuthn } from "../test/webauthn.ts";

const INVITE: LinkStartResponse = {
  token: "start-token",
  kind: "invite",
  name: "Sam",
  issuer_name: "Jordan",
  expires_at: "2026-11-04T12:00:00.000Z",
};

const redeemRoutes = (start: LinkStartResponse, verify = json({ ok: true, kind: start.kind })) =>
  mockFetch({
    "POST /api/links/start": json(start),
    "POST /api/links/options": json({ token: "challenge-token", options: { challenge: "c2" } }),
    "POST /api/links/verify": verify,
  });

describe("link redemption", () => {
  it("reads the code from the fragment, removes it, and sends it only in a body", async () => {
    const fetch = mockFetch({ "POST /api/links/start": json(INVITE) });
    renderApp("/link#code=secret-code");

    expect(await screen.findByRole("heading", { name: "Join the household diary" })).toBeInTheDocument();
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain("secret-code");
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]?.url).toBe("/api/links/start");
    expect(fetch.calls[0]?.body).toEqual({ code: "secret-code" });
    expect(screen.getByText(/Jordan invited you/)).toBeInTheDocument();
    expect(screen.getByText("Sam")).toBeInTheDocument();
    expect(screen.getByText("4 November 2026")).toBeInTheDocument();
  });

  it("works without the issuer and expiry fields that the server does not send yet", async () => {
    mockFetch({ "POST /api/links/start": json({ token: "t", kind: "invite", name: "Sam" }) });
    renderApp("/link#code=secret-code");

    expect(await screen.findByText(/Your household admin invited you/)).toBeInTheDocument();
    expect(screen.queryByText("Invite expires")).not.toBeInTheDocument();
  });

  it("creates the passkey and points a new user to sign-in", async () => {
    const webauthn = mockWebAuthn();
    const fetch = redeemRoutes(INVITE);
    const { user } = renderApp("/link#code=secret-code");

    await user.click(await screen.findByRole("button", { name: "Create passkey" }));

    expect(await screen.findByRole("heading", { name: "Passkey created" })).toBeInTheDocument();
    expect(webauthn.create).toHaveBeenCalledWith({
      publicKey: { parsed: "creation", options: { challenge: "c2" } },
    });
    expect(fetch.find("POST", "/api/links/options")[0]?.body).toEqual({ token: "start-token" });
    expect(fetch.find("POST", "/api/links/verify")[0]?.body).toEqual({
      token: "challenge-token",
      response: { id: "attestation", type: "public-key" },
    });
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    expect(screen.getByRole("heading", { name: "Passkey created" })).toHaveFocus();
  });

  it("sends a device link back to Account", async () => {
    mockWebAuthn();
    redeemRoutes({ ...INVITE, kind: "device", name: "Jordan", issuer_name: null });
    const { user } = renderApp("/link#code=device-code");

    expect(await screen.findByRole("heading", { name: "Add a passkey" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create passkey" }));

    expect(await screen.findByRole("link", { name: "Back to Account" })).toHaveAttribute("href", "/account");
  });

  it("warns that recovery replaces the old passkeys", async () => {
    redeemRoutes({ ...INVITE, kind: "recovery" });
    renderApp("/link#code=recovery-code");

    expect(await screen.findByRole("heading", { name: "Reset your access" })).toBeInTheDocument();
    expect(screen.getByText(/replaces all your old passkeys/)).toBeInTheDocument();
  });

  it("shows the bootstrap variant", async () => {
    redeemRoutes({ token: "t", kind: "bootstrap", name: "Administrator" });
    renderApp("/link#code=bootstrap-code");

    expect(await screen.findByRole("heading", { name: "Set up macros" })).toBeInTheDocument();
  });

  it("lets the user retry after closing the passkey prompt", async () => {
    const webauthn = mockWebAuthn();
    webauthn.create.mockImplementationOnce(webauthn.cancel);
    redeemRoutes(INVITE);
    const { user } = renderApp("/link#code=secret-code");

    await user.click(await screen.findByRole("button", { name: "Create passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The passkey prompt closed");

    await user.click(screen.getByRole("button", { name: "Create passkey" }));
    expect(await screen.findByRole("heading", { name: "Passkey created" })).toBeInTheDocument();
  });

  it("explains a used or expired link", async () => {
    mockFetch({ "POST /api/links/start": json({ error: "invalid_link" }, 404) });
    renderApp("/link#code=old");

    expect(await screen.findByRole("alert")).toHaveTextContent("This link has expired or was already used.");
  });

  it("explains a link without a code and calls nothing", async () => {
    const fetch = mockFetch({});
    renderApp("/link");

    expect(await screen.findByRole("alert")).toHaveTextContent("This link is incomplete.");
    expect(fetch.calls).toHaveLength(0);
  });

  it("explains a link that someone used while the page was open", async () => {
    mockWebAuthn();
    redeemRoutes(INVITE, json({ error: "invalid_link" }, 409));
    const { user } = renderApp("/link#code=secret-code");

    await user.click(await screen.findByRole("button", { name: "Create passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This invite has expired or was already used.",
    );
    expect(screen.getByRole("button", { name: "Create passkey" })).toBeDisabled();
  });

  it("no longer serves the old invite path", async () => {
    mockFetch({});
    renderApp("/invite#code=x");

    await waitFor(() => expect(screen.getByRole("heading", { name: "Page not found" })).toBeInTheDocument());
  });
});
