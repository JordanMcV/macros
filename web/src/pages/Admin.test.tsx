import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AdminUser, AuditEvent } from "../api/contract.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { ACCOUNT, renderApp } from "../test/render.tsx";

const USERS: AdminUser[] = [
  {
    user_id: "u1",
    display_name: "Jordan",
    role: "admin",
    disabled_at: null,
    created_at: "2026-10-20T09:00:00Z",
    passkeys: 2,
    connected_apps: 3,
    last_sign_in_at: "2026-10-28T09:00:00Z",
    recovery_pending: false,
  },
  {
    user_id: "u3",
    display_name: "Alex",
    role: "member",
    disabled_at: null,
    created_at: "2026-10-21T09:00:00Z",
    passkeys: 0,
    connected_apps: 0,
    last_sign_in_at: null,
    recovery_pending: true,
  },
];

const EVENTS: AuditEvent[] = [
  {
    id: "e0",
    at: "2026-10-28T09:15:00Z",
    kind: "account.step_up",
    actor_id: "u1",
    user_id: "u1",
    meta: { scope: "grant.revoke:g1" },
  },
  {
    id: "e1",
    at: "2026-10-28T09:14:00Z",
    kind: "oauth.grant_created",
    actor_id: "u1",
    user_id: "u1",
    meta: { client: "https://chatgpt.com/oauth/client.json" },
  },
];

function adminRoutes(overrides = {}) {
  return mockFetch({
    "GET /api/account": json(ACCOUNT),
    "GET /api/admin/users": json({ users: USERS }),
    "GET /api/admin/audit": json({ events: EVENTS, next_before: null }),
    ...overrides,
  });
}

describe("admin users page", () => {
  it("shows users with text status, and recent activity with names and without step-ups", async () => {
    adminRoutes();
    renderApp("/admin");

    const table = await screen.findByRole("table", { name: "Users" });
    const rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("JordanAdmin23");
    expect(rows[1]).toHaveTextContent("28 October 2026");
    expect(rows[1]).toHaveTextContent("Active");
    expect(rows[2]).toHaveTextContent("Never");
    expect(rows[2]).toHaveTextContent("Recovery link sent");
    expect(screen.getByText("2 users. Each diary is private to its user.")).toBeInTheDocument();
    expect(await screen.findByText("Jordan connected ChatGPT")).toBeInTheDocument();
    expect(screen.queryByText(/confirmed a change/)).not.toBeInTheDocument();
  });

  it("requires a reason of 3 characters, then creates a recovery link for the chosen user", async () => {
    const fetch = adminRoutes({
      "POST /api/admin/users/u3/recovery-links": json(
        { url: "https://macros.test/link#code=r", expires_at: new Date(Date.now() + 600_000).toISOString() },
        201,
      ),
    });
    const { user } = renderApp("/admin");

    await user.click(await screen.findByRole("button", { name: "Actions for Alex" }));
    await user.click(screen.getByRole("button", { name: "Reset access" }));
    const panel = within(screen.getByRole("region", { name: "Reset access for Alex" }));
    await user.type(panel.getByLabelText("Reason *"), "ab");
    await user.click(panel.getByRole("button", { name: "Reset access" }));

    expect(panel.getByRole("alert")).toHaveTextContent("Enter a reason of at least 3 characters.");
    expect(panel.getByLabelText("Reason *")).toHaveAttribute("aria-invalid", "true");
    expect(fetch.find("POST", "/api/admin/users/u3/recovery-links")).toHaveLength(0);

    await user.clear(panel.getByLabelText("Reason *"));
    await user.type(panel.getByLabelText("Reason *"), "Lost phone");
    await user.click(panel.getByRole("button", { name: "Reset access" }));

    expect(await panel.findByText("https://macros.test/link#code=r")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/admin/users/u3/recovery-links")[0]?.body).toEqual({
      reason: "Lost phone",
    });
  });

  it("knows the admin's own row from the account that the route guard loaded", async () => {
    adminRoutes();
    const { user } = renderApp("/admin");

    await user.click(await screen.findByRole("button", { name: "Actions for Jordan" }));

    expect(screen.getByRole("button", { name: "Reset access" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
  });

  it("returns focus to the row's actions button after Escape and after the reset panel closes", async () => {
    adminRoutes();
    const { user } = renderApp("/admin");

    const actions = await screen.findByRole("button", { name: "Actions for Alex" });
    await user.click(actions);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: "Reset access" })).not.toBeInTheDocument();
    expect(actions).toHaveFocus();

    await user.click(actions);
    await user.click(screen.getByRole("button", { name: "Reset access" }));
    expect(screen.getByRole("heading", { name: "Reset access for Alex" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("region", { name: "Reset access for Alex" })).not.toBeInTheDocument();
    expect(actions).toHaveFocus();
  });

  it("disables another user, and offers no disable for the admin's own row", async () => {
    const fetch = adminRoutes({ "POST /api/admin/users/u3/disable": json({ disabled: true }) });
    const { user } = renderApp("/admin");

    await user.click(await screen.findByRole("button", { name: "Actions for Jordan" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Actions for Alex" }));
    await user.click(screen.getByRole("button", { name: "Disable" }));

    await waitFor(() => expect(fetch.find("POST", "/api/admin/users/u3/disable")).toHaveLength(1));
    expect(fetch.find("POST", "/api/admin/users/u3/disable")[0]?.headers["content-type"]).toBe(
      "application/json",
    );
  });

  it("creates an invite and shows its link once", async () => {
    const fetch = adminRoutes({
      "POST /api/admin/invites": json(
        { url: "https://macros.test/link#code=i", expires_at: "2026-11-04T12:00:00.000Z" },
        201,
      ),
    });
    const { user } = renderApp("/admin");

    await user.click(await screen.findByRole("button", { name: "Create invite" }));
    await user.type(screen.getByLabelText("Name *"), "  Sam ");
    await user.click(screen.getByRole("button", { name: "Create invite" }));

    expect(await screen.findByText("https://macros.test/link#code=i")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Create an invite" })).toHaveFocus();
    expect(fetch.find("POST", "/api/admin/invites")[0]?.body).toEqual({ name: "Sam" });
  });

  it("starts each opening of Create invite clean, and returns focus to its button on close", async () => {
    adminRoutes({
      "POST /api/admin/invites": json(
        { url: "https://macros.test/link#code=i", expires_at: "2026-11-04T12:00:00.000Z" },
        201,
      ),
    });
    const { user } = renderApp("/admin");

    await user.click(await screen.findByRole("button", { name: "Create invite" }));
    expect(screen.getByLabelText("Name *")).toHaveFocus();
    await user.type(screen.getByLabelText("Name *"), "Sam");
    await user.click(screen.getByRole("button", { name: "Create invite" }));
    await screen.findByText("https://macros.test/link#code=i");
    await user.click(screen.getByRole("button", { name: "Done" }));

    const toggle = screen.getByRole("button", { name: "Create invite" });
    expect(toggle).toHaveFocus();
    await user.click(toggle);

    expect(screen.queryByText("https://macros.test/link#code=i")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Name *")).toHaveValue("");

    await user.type(screen.getByLabelText("Name *"), "Half typed");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Create invite" }));
    expect(screen.getByLabelText("Name *")).toHaveValue("");
  });

  it("gives the audit log link a 44 px target", async () => {
    adminRoutes();
    renderApp("/admin");

    expect(await screen.findByRole("link", { name: "Open audit log" })).toHaveClass("link-target");
  });

  it("explains once where the admin API runs when it answers 404", async () => {
    adminRoutes({
      "GET /api/admin/users": json({ error: "not_found" }, 404),
      "GET /api/admin/audit": json({ error: "not_found" }, 404),
    });
    renderApp("/admin");

    const message = await screen.findByText(/^The admin API is not available at this address\./);
    expect(message).toHaveTextContent("only on the tailnet admin address (port 8443)");
    expect(message).toHaveTextContent("only when ADMIN_ENABLED is true");
    expect(message).toHaveTextContent("use the macros command in the server container");
    expect(screen.getAllByText(/^The admin API is not available/)).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Recent activity" })).not.toBeInTheDocument();
  });
});

describe("admin audit page", () => {
  it("shows no older-events button while the server sends no cursor", async () => {
    adminRoutes();
    renderApp("/admin/audit");

    expect(await screen.findByText("Jordan confirmed a change with a passkey")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show older events" })).not.toBeInTheDocument();
  });

  it("loads older events when the server sends a cursor", async () => {
    const fetch = adminRoutes({
      "GET /api/admin/audit": (call: { url: string }) =>
        call.url.includes("before=")
          ? json({ events: [{ ...EVENTS[1], id: "e2", kind: "account.invite_redeemed" }], next_before: null })
          : json({ events: EVENTS, next_before: "e1" }),
    });
    const { user } = renderApp("/admin/audit");

    expect(await screen.findByText("Jordan connected ChatGPT")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show older events" }));

    expect(await screen.findByText("Jordan redeemed an invite")).toBeInTheDocument();
    expect(fetch.calls.map((call) => call.url)).toContain("/api/admin/audit?limit=100&before=e1");
  });
});

describe("admin invites page", () => {
  it("lists recent invites with their status and issuer", async () => {
    adminRoutes({
      "GET /api/admin/invites": json({
        invites: [
          {
            id: "i1",
            name: "Sam",
            issuer_name: "Jordan",
            created_at: "2026-10-27T20:02:00Z",
            expires_at: "2026-11-03T20:02:00Z",
            status: "open",
          },
          {
            id: "i0",
            name: "Alex",
            issuer_name: null,
            created_at: "2026-10-01T09:00:00Z",
            expires_at: "2026-10-08T09:00:00Z",
            status: "expired",
          },
        ],
      }),
    });
    renderApp("/admin/invites");

    const rows = within(await screen.findByRole("table", { name: "Invites" })).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("SamJordan27 October 20263 November 2026Open");
    expect(rows[2]).toHaveTextContent("AlexHost1 October 20268 October 2026Expired");
  });
});
