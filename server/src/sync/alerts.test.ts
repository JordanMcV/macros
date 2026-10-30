import { describe, expect, it, vi } from "vitest";
import { alertText, webhookAlerter } from "./alerts.ts";

// No test reaches the network: the fetch is a stub.
describe("webhookAlerter", () => {
  const alert = { kind: "unit_quarantined", source: "off", unit_id: "delta-1", detail: "bad gzip" } as const;

  it("posts the alert as JSON with a readable text", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    await webhookAlerter({ url: "https://hooks.example/macros", fetch }).send(alert);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hooks.example/macros");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(String(init.body))).toEqual({ text: alertText(alert), alert });
    expect(alertText(alert)).toContain("delta-1");
  });

  it.each([
    ["no URL is set", undefined, 0],
    ["a URL is set", "https://hooks.example/macros", 1],
  ])("logs the alert exactly once when %s", async (_label, url, requests) => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await webhookAlerter({ url, fetch }).send(alert);
    const records = errors.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .filter((record) => record.message === "[Sync] Alert");
    errors.mockRestore();
    expect(fetch).toHaveBeenCalledTimes(requests);
    expect(records).toEqual([
      expect.objectContaining({
        level: "warn",
        alert_kind: "unit_quarantined",
        source: "off",
        text: alertText(alert),
      }),
    ]);
  });

  it("never throws when the webhook fails or refuses", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      webhookAlerter({ url: "https://hooks.example/x", fetch: failing }).send(alert),
    ).resolves.toBeUndefined();
    const refusing = vi.fn(async () => new Response("no", { status: 500 }));
    await expect(
      webhookAlerter({ url: "https://hooks.example/x", fetch: refusing }).send(alert),
    ).resolves.toBeUndefined();
  });

  it("gives up at its deadline", async () => {
    const hanging = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const started = Date.now();
    await webhookAlerter({
      url: "https://hooks.example/x",
      fetch: hanging as unknown as typeof fetch,
      deadlineMs: 50,
    }).send(alert);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
