import { readFileSync } from "node:fs";
import { validateCimdMetadata } from "@better-auth/cimd";
import { describe, expect, it } from "vitest";
import { DEFAULT_CIMD_CLIENT_IDS } from "../config.ts";
import { withDeadline } from "./cimd-transport.ts";

describe("withDeadline", () => {
  it("settles at the deadline when the transport stalls before honouring the signal", async () => {
    // Like the CIMD Node transport while it awaits dns.lookup.
    const stalled = () => new Promise<Response>(() => {});
    await expect(withDeadline(stalled, 50)("https://claude.ai/x")).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("settles when the caller's signal aborts first", async () => {
    const controller = new AbortController();
    const pending = withDeadline(() => new Promise<Response>(() => {}), 10_000)("https://claude.ai/x", {
      signal: controller.signal,
    });
    controller.abort(new Error("caller timeout"));
    await expect(pending).rejects.toThrow("caller timeout");
  });

  it("passes the response through with a combined signal", async () => {
    let seen: AbortSignal | null | undefined;
    const fetch = withDeadline(async (_input, init) => {
      seen = init?.signal;
      return new Response("ok");
    }, 1000);
    expect(await (await fetch("https://claude.ai/x")).text()).toBe("ok");
    expect(seen).toBeInstanceOf(AbortSignal);
  });
});

describe("vendor CIMD documents", () => {
  it.each(["claude", "claude-code", "chatgpt"])("%s passes the mcp-2026-07-28 profile", (name) => {
    const document = JSON.parse(
      readFileSync(new URL(`../../test/fixtures/cimd/${name}.json`, import.meta.url), "utf8"),
    );
    expect(DEFAULT_CIMD_CLIENT_IDS).toContain(document.client_id);
    const result = validateCimdMetadata(document.client_id, document, { metadataProfile: "mcp-2026-07-28" });
    expect(result.valid, result.error).toBe(true);
  });
});
