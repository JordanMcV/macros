import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AdminUser, AuditEvent } from "../api/contract.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp, SESSION } from "../test/render.tsx";

const USERS: AdminUser[] = [
  {
    id: "u1",
    name: "Jordan",
    role: "admin",
    passkeyCount: 2,
    connectedAppCount: 3,
    lastSignInAt: "2026-10-28T09:00:00Z",
    status: "active",
  },
  {
    id: "u3",
    name: "Alex",
    role: "member",
    passkeyCount: 0,
    connectedAppCount: 0,
    lastSignInAt: null,
    status: "recovery_pending",
  },
];

const EVENTS: AuditEvent[] = [
  {
    id: "e1",
    at: "2026-10-28T09:14:00Z",
    kind: "oauth.connected",
    actor: { id: "u1", name: "Jordan" },
    user: { id: "u1", name: "Jordan" },
    meta: { clientName: "ChatGPT" },
  },
];

function adminRoutes(overrides = {}) {
  return mockFetch({
    "GET /get-session": json(SESSION),
    "GET /api/admin/users": json({ users: USERS }),
    "GET /api/admin/audit": json({ events: EVENTS, nextBefore: null }),
    ...overrides,
  });
}

describe("admin users page", () => {
  it("shows users with text status and recent activity", async () => {
    adminRoutes();
    renderApp("/admin");

    const table = await screen.findByRole("table", { name: "Users" });
    const rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("JordanAdmin23");
    expect(rows[2]).toHaveTextContent("Never");
    expect(rows[2]).toHaveTextContent("Recovery link sent");
    expect(screen.getByText("2 users. Each diary is private to its user.")).toBeInTheDocument();
    expect(await screen.findByText("Jordan connected ChatGPT")).toBeInTheDocument();
  });

  it("requires a reason, then creates a recovery link for the chosen user", async () => {
    const fetch = adminRoutes({
      "POST /api/admin/users/u3/recovery-links": json(
        {
          url: "https://macros.test/recover#code=r",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        201,
      ),
    });
    const { user } = renderApp("/admin");

    await user.click(await screen.findByRole("button", { name: "Actions for Alex" }));
    await user.click(screen.getByRole("button", { name: "Reset access" }));
    const panel = within(screen.getByRole("region", { name: "Reset access for Alex" }));
    await user.click(panel.getByRole("button", { name: "Reset access" }));

    expect(panel.getByRole("alert")).toHaveTextContent("Enter a reason.");
    expect(panel.getByLabelText("Reason *")).toHaveAttribute("aria-invalid", "true");
    expect(fetch.find("POST", "/api/admin/users/u3/recovery-links")).toHaveLength(0);

    await user.type(panel.getByLabelText("Reason *"), "Lost phone");
    await user.click(panel.getByRole("button", { name: "Reset access" }));

    expect(await panel.findByText("https://macros.test/recover#code=r")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/admin/users/u3/recovery-links")[0]?.body).toEqual({
      reason: "Lost phone",
    });
  });

  it("creates an invite and shows its link once", async () => {
    const fetch = adminRoutes({
      "POST /api/admin/invites": json(
        { url: "https://macros.test/invite#code=i", expiresAt: "2026-11-04T12:00:00.000Z" },
        201,
      ),
    });
    const { user } = renderApp("/admin");

    await user.click(await screen.findByRole("button", { name: "Create invite" }));
    await user.type(screen.getByLabelText("Name *"), "  Sam ");
    await user.click(screen.getByRole("button", { name: "Create invite" }));

    expect(await screen.findByText("https://macros.test/invite#code=i")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/admin/invites")[0]?.body).toEqual({ name: "Sam" });
  });

  it("explains that admin pages need the tailnet listener", async () => {
    adminRoutes({ "GET /api/admin/users": json({ error: "not_found" }, 404) });
    renderApp("/admin");

    expect(
      await screen.findByText("Admin pages work only on the tailnet address, port 8443."),
    ).toBeInTheDocument();
  });
});

describe("admin audit page", () => {
  it("loads older events on request", async () => {
    const fetch = adminRoutes({
      "GET /api/admin/audit": (call: { url: string }) =>
        call.url.includes("before=")
          ? json({ events: [{ ...EVENTS[0], id: "e2", kind: "invite.redeemed" }], nextBefore: null })
          : json({ events: EVENTS, nextBefore: "e1" }),
    });
    const { user } = renderApp("/admin/audit");

    expect(await screen.findByText("Jordan connected ChatGPT")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show older events" }));

    expect(await screen.findByText("Jordan redeemed an invite")).toBeInTheDocument();
    expect(fetch.calls.map((call) => call.url)).toContain("/api/admin/audit?limit=50&before=e1");
    expect(screen.queryByRole("button", { name: "Show older events" })).not.toBeInTheDocument();
  });
});
