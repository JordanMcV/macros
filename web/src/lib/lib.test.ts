import { describe, expect, it } from "vitest";
import type { AuditEvent } from "../api/contract.ts";
import { describeEvent } from "./audit.ts";
import { expiresIn, formatShortDateTime, timeAgo } from "./format.ts";
import { clientLabel, isLoopback, oauthQueryFrom } from "./oauth.ts";
import { parseSearch, stringifySearch } from "./search.ts";

describe("oauth helpers", () => {
  it("treats a query as an OAuth query only when it is signed", () => {
    expect(oauthQueryFrom("?client_id=x&sig=abc")).toBe("client_id=x&sig=abc");
    expect(oauthQueryFrom("?next=/account")).toBeUndefined();
    expect(oauthQueryFrom("")).toBeUndefined();
  });

  it("names known clients and falls back to the metadata host", () => {
    expect(clientLabel("https://claude.ai/oauth/claude-code-client-metadata")).toBe("Claude Code");
    expect(clientLabel("https://example.com/client.json")).toBe("example.com");
    expect(clientLabel("https://chatgpt.com/oauth/client.json", "ChatGPT Plus")).toBe("ChatGPT Plus");
    expect(clientLabel(null)).toBe("An app");
  });

  it("detects loopback redirects", () => {
    expect(isLoopback("http://localhost:3333/callback")).toBe(true);
    expect(isLoopback("http://127.0.0.1/callback")).toBe(true);
    expect(isLoopback("http://[::1]:8080/callback")).toBe(true);
    expect(isLoopback("https://claude.ai/api/mcp/auth_callback")).toBe(false);
    expect(isLoopback("not a url")).toBe(false);
  });
});

describe("search serialisation", () => {
  it("keeps repeated keys and string values through a round trip", () => {
    const query = "?client_id=https%3A%2F%2Fclaude.ai%2Fx&resource=a&resource=b&exp=1761700000&sig=abc";
    const parsed = parseSearch(query);
    expect(parsed).toEqual({
      client_id: "https://claude.ai/x",
      resource: ["a", "b"],
      exp: "1761700000",
      sig: "abc",
    });
    expect(parseSearch(stringifySearch(parsed))).toEqual(parsed);
  });

  it("drops empty values and returns an empty string for no values", () => {
    expect(stringifySearch({ a: undefined })).toBe("");
    expect(stringifySearch({ next: "/admin" })).toBe("?next=%2Fadmin");
  });
});

describe("formatting", () => {
  const now = new Date(2026, 9, 28, 12, 0);

  it("describes how long ago something happened", () => {
    expect(timeAgo(new Date(2026, 9, 28, 11, 48).toISOString(), now)).toBe("12 minutes ago");
    expect(timeAgo(new Date(2026, 9, 28, 11, 59).toISOString(), now)).toBe("1 minute ago");
    expect(timeAgo(new Date(2026, 9, 28, 8, 0).toISOString(), now)).toBe("today");
    expect(timeAgo(new Date(2026, 9, 27, 22, 0).toISOString(), now)).toBe("yesterday");
    expect(timeAgo(new Date(2026, 9, 25, 9, 0).toISOString(), now)).toBe("3 days ago");
    expect(timeAgo(new Date(2026, 9, 1, 9, 0).toISOString(), now)).toBe("1 October 2026");
  });

  it("describes when a link expires", () => {
    expect(expiresIn(new Date(2026, 9, 28, 12, 10).toISOString(), now)).toBe("in 10 minutes");
    expect(expiresIn(new Date(2026, 10, 4, 12, 0).toISOString(), now)).toBe("on 4 November 2026");
    expect(expiresIn(new Date(2026, 9, 28, 11, 0).toISOString(), now)).toBe("now");
  });

  it("formats the short audit time", () => {
    expect(formatShortDateTime(new Date(2026, 9, 28, 9, 14).toISOString())).toBe("28 Oct 09:14");
  });
});

describe("audit lines", () => {
  const names = new Map([
    ["a", "Jordan"],
    ["m", "Sam"],
  ]);
  const event = (kind: string, meta: Record<string, unknown> = {}): AuditEvent => ({
    id: "e",
    at: "2026-10-28T09:14:00Z",
    kind,
    actor_id: "a",
    user_id: "m",
    meta,
  });

  it("writes one sentence per known kind and keeps unknown kinds visible", () => {
    expect(
      describeEvent(event("oauth.grant_created", { client: "https://chatgpt.com/oauth/client.json" }), names),
    ).toBe("Jordan connected ChatGPT");
    expect(describeEvent(event("account.recovery_issued", { reason: "Lost phone" }), names)).toBe(
      "Jordan created a recovery link for Sam (Lost phone)",
    );
    expect(describeEvent({ ...event("account.recovered"), actor_id: null }, names)).toBe(
      "Sam reset their access",
    );
    expect(describeEvent({ ...event("oauth.grant_revoked"), actor_id: null }, names)).toBe(
      "macros disconnected an app for Sam",
    );
    expect(describeEvent({ ...event("auth.sign_in"), actor_id: "gone" }, names)).toBe(
      "A removed user signed in",
    );
    expect(describeEvent(event("sync.failed"), names)).toBe("Jordan: sync.failed");
  });

  it("names the host as the actor of a host command", () => {
    const host = (kind: string) => describeEvent({ ...event(kind, { via: "host" }), actor_id: null }, names);
    expect(host("account.disabled")).toBe("The host disabled Sam");
    expect(host("account.recovery_issued")).toBe("The host created a recovery link for Sam");
    expect(
      describeEvent(
        { ...event("account.invite_issued", { via: "host" }), actor_id: null, user_id: null },
        names,
      ),
    ).toBe("The host created an invite");
  });
});
