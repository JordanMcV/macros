import { describe, expect, it, vi } from "vitest";
import { createOffClient, MAX_RESPONSE_BYTES, OFF_FIELDS, userAgent } from "./off-client.ts";

const BARCODE = "5099349001102";
const product = { code: BARCODE, product_name: "Wholemeal Bread", last_modified_t: 1792800000, rev: 27 };

// No test reaches the network: every fetch is a stub.
function stub(...responses: Array<Response | ((signal: AbortSignal) => Promise<Response>)>) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), init: init ?? {} });
    const next = responses.shift();
    if (!next) {
      throw new Error("unexpected fetch");
    }
    return typeof next === "function" ? next(init?.signal as AbortSignal) : next;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

describe("off client", () => {
  it("asks the v2 product API for the normaliser's fields, with the User-Agent OFF asks for", async () => {
    const { fetch, calls } = stub(
      json({ code: BARCODE, product, status: 1, status_verbose: "product found" }),
    );
    const result = await createOffClient({ fetch, contact: "me@example.com" }).lookup(BARCODE);
    expect(result).toEqual({ kind: "found", product: { ...product, code: BARCODE } });
    const [call] = calls;
    expect(call?.url.origin).toBe("https://world.openfoodfacts.org");
    expect(call?.url.pathname).toBe(`/api/v2/product/${BARCODE}`);
    expect(call?.url.searchParams.get("fields")?.split(",")).toEqual([...OFF_FIELDS]);
    expect(call?.init.headers).toMatchObject({ "User-Agent": "macros/0.1.0 (me@example.com)" });
    expect(call?.init.redirect).toBe("manual");
    expect(userAgent("https://example.com/contact")).toBe("macros/0.1.0 (https://example.com/contact)");
  });

  it.each([
    ["HTTP 404", new Response("{}", { status: 404 })],
    ["status 0", json({ code: BARCODE, status: 0, status_verbose: "product not found" })],
  ])("reports %s as not found", async (_label, response) => {
    const { fetch } = stub(response);
    expect(await createOffClient({ fetch, contact: "c" }).lookup(BARCODE)).toEqual({ kind: "not_found" });
  });

  it.each([
    ["a server error", new Response("busy", { status: 503 }), "http_503"],
    ["invalid JSON", new Response("<html>", { status: 200 }), "invalid_json"],
    ["another product's code", json({ status: 1, product: { ...product, code: "123" } }), "code_mismatch"],
    ["a product that is not an object", json({ status: 1, product: "x" }), "invalid_product"],
  ])("fails on %s", async (_label, response, reason) => {
    const { fetch } = stub(response);
    expect(await createOffClient({ fetch, contact: "c" }).lookup(BARCODE)).toEqual({
      kind: "failed",
      reason,
    });
  });

  it("refuses a redirect to another host or to http", async () => {
    for (const location of ["https://evil.example/api", "http://world.openfoodfacts.org/api/v2/product/1"]) {
      const { fetch } = stub(new Response(null, { status: 302, headers: { location } }));
      expect(await createOffClient({ fetch, contact: "c" }).lookup(BARCODE)).toEqual({
        kind: "failed",
        reason: "redirect_to_other_host",
      });
    }
  });

  it("follows a redirect on OFF's own host", async () => {
    const { fetch, calls } = stub(
      new Response(null, { status: 301, headers: { location: `/api/v2/product/${BARCODE}?fields=code` } }),
      json({ status: 1, product }),
    );
    expect(await createOffClient({ fetch, contact: "c" }).lookup(BARCODE)).toMatchObject({ kind: "found" });
    expect(calls[1]?.url.href).toBe(`https://world.openfoodfacts.org/api/v2/product/${BARCODE}?fields=code`);
  });

  it("refuses a response over 1 MB, declared or streamed", async () => {
    const declared = stub(
      new Response("{}", { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }),
    );
    expect(await createOffClient({ fetch: declared.fetch, contact: "c" }).lookup(BARCODE)).toEqual({
      kind: "failed",
      reason: "response_too_large",
    });
    const chunk = new Uint8Array(256 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        if (sent > 4 * MAX_RESPONSE_BYTES) {
          controller.close();
        }
      },
    });
    const streamed = stub(new Response(body, { status: 200 }));
    expect(await createOffClient({ fetch: streamed.fetch, contact: "c" }).lookup(BARCODE)).toEqual({
      kind: "failed",
      reason: "response_too_large",
    });
    expect(sent).toBeLessThan(2 * MAX_RESPONSE_BYTES);
  });

  it("gives up at the deadline", async () => {
    const { fetch } = stub(
      (signal) =>
        new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    const started = Date.now();
    expect(await createOffClient({ fetch, contact: "c", deadlineMs: 50 }).lookup(BARCODE)).toEqual({
      kind: "failed",
      reason: "timeout",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("reports a network error", async () => {
    const { fetch } = stub(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await createOffClient({ fetch, contact: "c" }).lookup(BARCODE)).toEqual({
      kind: "failed",
      reason: "network_error",
    });
  });

  it("never fetches for an invalid barcode", async () => {
    const { fetch, calls } = stub();
    expect(await createOffClient({ fetch, contact: "c" }).lookup("../admin")).toEqual({
      kind: "failed",
      reason: "invalid_barcode",
    });
    expect(calls).toEqual([]);
  });
});
