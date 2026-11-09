import { readFileSync } from "node:fs";
import { validateCimdMetadata } from "@better-auth/cimd";
import { describe, expect, it } from "vitest";
import { DEFAULT_CIMD_CLIENT_IDS } from "../config.ts";
import { withDeadline, withSharedFetches } from "./cimd-transport.ts";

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

describe("withSharedFetches", () => {
  it("makes one outbound fetch per URL for a burst, and hands each caller a readable body", async () => {
    const calls: string[] = [];
    const fetch = withSharedFetches(async (input) => {
      calls.push(String(input));
      return new Response('{"keys":[]}');
    }, 30_000);
    const bodies = await Promise.all(
      Array.from({ length: 20 }, async () => (await fetch("https://chatgpt.com/jwks.json")).text()),
    );
    expect(bodies).toEqual(Array(20).fill('{"keys":[]}'));
    expect(await (await fetch("https://claude.ai/other")).text()).toBe('{"keys":[]}');
    expect(calls).toEqual(["https://chatgpt.com/jwks.json", "https://claude.ai/other"]);
  });

  it("fetches again after the window, and does not share a failure", async () => {
    let calls = 0;
    let fail = true;
    const fetch = withSharedFetches(async () => {
      calls += 1;
      if (fail) throw new Error("down");
      return new Response("ok");
    }, 20);
    await expect(fetch("https://chatgpt.com/jwks.json")).rejects.toThrow("down");
    fail = false;
    expect(await (await fetch("https://chatgpt.com/jwks.json")).text()).toBe("ok");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await fetch("https://chatgpt.com/jwks.json");
    expect(calls).toBe(3);
  });
});
