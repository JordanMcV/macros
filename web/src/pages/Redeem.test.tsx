import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";
import { mockWebAuthn } from "../test/webauthn.ts";

const START = {
  token: "start-token",
  name: "Sam",
  issuerName: "Jordan",
  expiresAt: "2026-11-04T12:00:00.000Z",
};

describe("link redemption", () => {
  it("reads the invite code from the fragment, removes it, and sends it only in a body", async () => {
    const fetch = mockFetch({ "POST /api/links/start": json(START) });
    renderApp("/invite#code=secret-code");

    expect(await screen.findByRole("heading", { name: "Join the household diary" })).toBeInTheDocument();
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain("secret-code");
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]?.url).toBe("/api/links/start");
    expect(fetch.calls[0]?.body).toEqual({ kind: "invite", code: "secret-code" });
    expect(screen.getByText(/Jordan invited you/)).toBeInTheDocument();
    expect(screen.getByText("Sam")).toBeInTheDocument();
    expect(screen.getByText("4 November 2026")).toBeInTheDocument();
  });

  it("creates the passkey and points to sign-in", async () => {
    const webauthn = mockWebAuthn();
    const fetch = mockFetch({
      "POST /api/links/start": json(START),
      "POST /api/links/options": json({ token: "challenge-token", options: { challenge: "c2" } }),
      "POST /api/links/verify": json({ ok: true }),
    });
    const { user } = renderApp("/invite#code=secret-code");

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
  });

  it("lets the user retry after closing the passkey prompt", async () => {
    const webauthn = mockWebAuthn();
    webauthn.create.mockImplementationOnce(webauthn.cancel);
    mockFetch({
      "POST /api/links/start": json(START),
      "POST /api/links/options": json({ token: "challenge-token", options: { challenge: "c2" } }),
      "POST /api/links/verify": json({ ok: true }),
    });
    const { user } = renderApp("/invite#code=secret-code");

    await user.click(await screen.findByRole("button", { name: "Create passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The passkey prompt closed");

    await user.click(screen.getByRole("button", { name: "Create passkey" }));
    expect(await screen.findByRole("heading", { name: "Passkey created" })).toBeInTheDocument();
  });

  it("explains a used or expired invite", async () => {
    mockFetch({ "POST /api/links/start": json({ error: "invalid_link" }, 404) });
    renderApp("/invite#code=old");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This invite has expired or was already used. Ask the admin for a new one.",
    );
  });

  it("explains a link without a code and calls nothing", async () => {
    const fetch = mockFetch({});
    renderApp("/link");

    expect(await screen.findByRole("alert")).toHaveTextContent("This link is incomplete.");
    expect(fetch.calls).toHaveLength(0);
  });

  it("uses the device link copy and kind", async () => {
    const fetch = mockFetch({
      "POST /api/links/start": json({ ...START, name: "Jordan", issuerName: null }),
    });
    renderApp("/link#code=device-code");

    expect(await screen.findByRole("heading", { name: "Add this device" })).toBeInTheDocument();
    expect(fetch.calls[0]?.body).toEqual({ kind: "device", code: "device-code" });
  });

  it("warns that recovery replaces the old passkeys", async () => {
    const fetch = mockFetch({ "POST /api/links/start": json(START) });
    renderApp("/recover#code=recovery-code");

    expect(await screen.findByRole("heading", { name: "Reset your access" })).toBeInTheDocument();
    expect(screen.getByText(/replaces all your old passkeys/)).toBeInTheDocument();
    await waitFor(() => expect(fetch.calls[0]?.body).toEqual({ kind: "recovery", code: "recovery-code" }));
  });

  it("explains a link that someone used while the page was open", async () => {
    mockWebAuthn();
    mockFetch({
      "POST /api/links/start": json(START),
      "POST /api/links/options": json({ token: "challenge-token", options: { challenge: "c2" } }),
      "POST /api/links/verify": json({ error: "invalid_link" }, 409),
    });
    const { user } = renderApp("/invite#code=secret-code");

    await user.click(await screen.findByRole("button", { name: "Create passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This invite has expired or was already used.",
    );
    expect(screen.getByRole("button", { name: "Create passkey" })).toBeDisabled();
  });
});
