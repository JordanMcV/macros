import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ConsentRequest } from "../api/contract.ts";
import { browser } from "../lib/browser.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

const QUERY = "client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fmcp-oauth-client-metadata&exp=1761700000&sig=abc";

const CLAUDE: ConsentRequest = {
  user: { name: "Jordan" },
  client: { id: "https://claude.ai/oauth/mcp-oauth-client-metadata", name: "Claude" },
  redirect_uri: "https://claude.ai/api/mcp/auth_callback",
  scopes: ["macros:read", "macros:write", "offline_access"],
};

describe("consent page", () => {
  it("shows the client, publisher, redirect host, scopes and data notice", async () => {
    const fetch = mockFetch({ "GET /api/consent": json(CLAUDE) });
    renderApp(`/consent?${QUERY}`);

    expect(await screen.findByRole("heading", { name: "Connect Claude to your diary" })).toBeInTheDocument();
    expect(fetch.calls[0]?.url).toBe(`/api/consent?${new URLSearchParams(QUERY)}`);
    expect(
      screen.getByText("Signed in as Jordan. Check the details before you approve."),
    ).toBeInTheDocument();
    const details = screen.getAllByRole("definition")[0]?.closest("dl");
    expect(details).toHaveTextContent("AppClaude");
    expect(details).toHaveTextContent("Published byclaude.ai");
    expect(details).toHaveTextContent("Sends you back toclaude.ai");
    const scopes = within(screen.getByRole("region", { name: "Claude will be able to" })).getAllByRole(
      "listitem",
    );
    expect(scopes.map((item) => item.textContent)).toEqual([
      "Read your diary, goals and reports, and search foods",
      "Add, change and delete diary entries, and create your own foods",
      "Stay connected until you disconnect it",
    ]);
    expect(
      screen.getByText(/Diary data that macros returns to Claude goes to claude.ai/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/program on your own computer/)).not.toBeInTheDocument();
  });

  it("names the provider in the data notice when the server sends one", async () => {
    mockFetch({ "GET /api/consent": json({ ...CLAUDE, provider: "Anthropic" }) });
    renderApp(`/consent?${QUERY}`);

    expect(
      await screen.findByText(/Diary data that macros returns to Claude goes to Anthropic/),
    ).toBeInTheDocument();
  });

  it("warns about a loopback redirect", async () => {
    mockFetch({
      "GET /api/consent": json({
        ...CLAUDE,
        client: { id: "https://claude.ai/oauth/claude-code-client-metadata", name: "Claude Code" },
        redirect_uri: "http://localhost:53682/callback",
        scopes: ["macros:read"],
      }),
    });
    renderApp(`/consent?${QUERY}`);

    expect(await screen.findByText(/sends you back to a program on your own computer/)).toBeInTheDocument();
    expect(screen.getByText("localhost:53682")).toBeInTheDocument();
  });

  it("approves once and follows the redirect", async () => {
    const assign = vi.spyOn(browser, "assign").mockImplementation(() => {});
    const fetch = mockFetch({
      "GET /api/consent": json(CLAUDE),
      "POST /oauth2/consent": json({ redirect: true, url: "https://claude.ai/api/mcp/auth_callback?code=c" }),
    });
    const { user } = renderApp(`/consent?${QUERY}`);

    await user.click(await screen.findByRole("button", { name: "Approve" }));

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?code=c"),
    );
    expect(fetch.find("POST", "/oauth2/consent")[0]?.body).toEqual({
      accept: true,
      oauth_query: new URLSearchParams(QUERY).toString(),
    });
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
  });

  it("denies", async () => {
    vi.spyOn(browser, "assign").mockImplementation(() => {});
    const fetch = mockFetch({
      "GET /api/consent": json(CLAUDE),
      "POST /oauth2/consent": json({ url: "https://claude.ai/api/mcp/auth_callback?error=access_denied" }),
    });
    const { user } = renderApp(`/consent?${QUERY}`);

    await user.click(await screen.findByRole("button", { name: "Deny" }));

    await waitFor(() =>
      expect(fetch.find("POST", "/oauth2/consent")[0]?.body).toMatchObject({ accept: false }),
    );
  });

  it("sends an expired session back to sign-in with the same request", async () => {
    mockFetch({
      "GET /api/consent": json({ error: "unauthorized" }, 401),
    });
    const { router } = renderApp(`/consent?${QUERY}`);

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(new URLSearchParams(router.state.location.searchStr).get("sig")).toBe("abc");
    expect(screen.getByRole("note")).toHaveTextContent("Claude wants to connect");
  });

  it("explains an invalid or expired request", async () => {
    mockFetch({ "GET /api/consent": json({ error: "invalid_request" }, 400) });
    renderApp(`/consent?${QUERY}`);

    expect(await screen.findByRole("heading", { name: "This request has ended" })).toBeInTheDocument();
  });

  it("does not call the server without a signed query", async () => {
    const fetch = mockFetch({});
    renderApp("/consent?client_id=x");

    expect(await screen.findByText(/The link is incomplete/)).toBeInTheDocument();
    expect(fetch.calls).toHaveLength(0);
  });
});
