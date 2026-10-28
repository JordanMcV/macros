import { describe, expect, it } from "vitest";
import { json, mockFetch } from "../test/fetch.ts";
import { api } from "./client.ts";
import { ApiError } from "./http.ts";

describe("api client", () => {
  it("sends JSON bodies with a JSON content type and same-origin credentials", async () => {
    const fetch = mockFetch({ "POST /api/links/start": json({ token: "t" }) });
    await api.startLink("invite", "secret-code");
    const [call] = fetch.calls;
    expect(call?.url).toBe("/api/links/start");
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.body).toEqual({ kind: "invite", code: "secret-code" });
  });

  it("passes the oauth_query to passkey verification only when there is one", async () => {
    const fetch = mockFetch({ "POST /passkey/verify-authentication": json({ url: "/consent?sig=x" }) });
    const response = { id: "a" } as unknown as AuthenticationResponseJSON;
    await api.signIn(response);
    await api.signIn(response, "client_id=c&sig=x");
    expect(fetch.calls.map((call) => call.body)).toEqual([
      { response },
      { response, oauth_query: "client_id=c&sig=x" },
    ]);
  });

  it("posts the consent decision to Better Auth with the signed query", async () => {
    const fetch = mockFetch({ "POST /oauth2/consent": json({ url: "https://claude.ai/cb?code=1" }) });
    await expect(api.decideConsent(true, "a=1&sig=s")).resolves.toEqual({
      url: "https://claude.ai/cb?code=1",
    });
    expect(fetch.calls[0]?.body).toEqual({ accept: true, oauth_query: "a=1&sig=s" });
  });

  it("puts the signed query on the consent details request", async () => {
    const fetch = mockFetch({ "GET /api/consent": json({}) });
    await api.consentRequest("client_id=c&sig=s");
    expect(fetch.calls[0]?.url).toBe("/api/consent?client_id=c&sig=s");
  });

  it("maps the app's error shape and Better Auth's error shape to ApiError", async () => {
    mockFetch({
      "POST /api/account/passkeys/p1/remove": json({ error: "last_passkey" }, 409),
      "GET /passkey/generate-authenticate-options": json({ code: "BAD", message: "Bad request" }, 400),
    });
    await expect(api.removePasskey("p1", "grant")).rejects.toMatchObject({
      status: 409,
      code: "last_passkey",
    });
    await expect(api.signInOptions()).rejects.toMatchObject({
      status: 400,
      code: "BAD",
      message: "Bad request",
    });
  });

  it("turns a failed fetch into a network ApiError", async () => {
    mockFetch({
      "GET /get-session": () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const error = await api.getSession().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 0, code: "network_error" });
  });

  it("returns undefined for 204 responses", async () => {
    mockFetch({ "POST /api/account/connected-apps/g%2F1/revoke": { status: 204 } });
    await expect(api.revokeApp("g/1", "grant")).resolves.toBeUndefined();
  });

  it("reads the export filename from Content-Disposition", async () => {
    mockFetch({
      "POST /api/account/export": new Response("a,b\n", {
        headers: { "content-disposition": 'attachment; filename="macros-2026-10-28.csv"' },
      }),
    });
    const result = await api.exportData("csv", "grant");
    expect(result.filename).toBe("macros-2026-10-28.csv");
    await expect(result.blob.text()).resolves.toBe("a,b\n");
  });

  it("builds the audit query", async () => {
    const fetch = mockFetch({ "GET /api/admin/audit": json({ events: [], nextBefore: null }) });
    await api.audit(50, "cursor 1");
    expect(fetch.calls[0]?.url).toBe("/api/admin/audit?limit=50&before=cursor+1");
  });
});
