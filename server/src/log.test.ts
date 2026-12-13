import { afterEach, describe, expect, it, vi } from "vitest";
import { addLogContext, describeError, log, redact, withLogContext } from "./log.ts";

const lines = () =>
  vi
    .mocked(console.log)
    .mock.calls.concat(vi.mocked(console.error).mock.calls)
    .map(([line]) => JSON.parse(String(line)));

describe("log", () => {
  afterEach(() => vi.restoreAllMocks());

  it("redacts tokens, codes, and passkey payloads at any depth", () => {
    expect(
      redact({
        access_token: "eyJ",
        nested: { refresh_token: "r", code: "c", inviteCode: "i", ok: 1 },
        list: [{ response: { clientDataJSON: "x" } }, { challenge: "y" }],
        authorization: "Bearer x",
        error_code: "23505",
        path: "/api/links/start",
      }),
    ).toEqual({
      access_token: "[redacted]",
      nested: { refresh_token: "[redacted]", code: "[redacted]", inviteCode: "[redacted]", ok: 1 },
      list: [{ response: "[redacted]" }, { challenge: "[redacted]" }],
      authorization: "[redacted]",
      error_code: "23505",
      path: "/api/links/start",
    });
  });

  it("redacts the iPhone app's PKCE verifier, state, and redirect URL, which carries a code", () => {
    expect(redact({ verifier: "v", state: "s", redirect: "macros-app://link?code=c", app_id: "a" })).toEqual({
      verifier: "[redacted]",
      state: "[redacted]",
      redirect: "[redacted]",
      app_id: "a",
    });
  });

  it("keeps the assistant's token counts, which are numbers, not secrets", () => {
    expect(redact({ prompt_tokens: 120, completion_tokens: 30 })).toEqual({
      prompt_tokens: 120,
      completion_tokens: 30,
    });
  });

  it("carries request_id, user_id, and client from the context", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await withLogContext({ request_id: "r1", listener: "public" }, async () => {
      addLogContext({ user_id: "u1", client: "https://claude.ai/oauth/mcp-oauth-client-metadata" });
      log.info("[Test] Line", { token: "secret" });
    });
    log.info("[Test] Outside");
    const [inside, outside] = lines();
    expect(inside).toMatchObject({
      request_id: "r1",
      user_id: "u1",
      listener: "public",
      token: "[redacted]",
    });
    expect(inside.client).toContain("claude.ai");
    expect(outside.request_id).toBeUndefined();
  });

  it("describes errors by class and code only", () => {
    const error = new Error('insert into "user" values ($1) params: secret@example.com', {
      cause: Object.assign(new Error("duplicate key"), { code: "23505" }),
    });
    expect(describeError(error)).toEqual({ error_class: "Error", error_code: "23505" });
  });
});
