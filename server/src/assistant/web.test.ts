import { describe, expect, it } from "vitest";
import { cachedFetcher, checkUrl, fetchPublicPage, htmlToText, isPublicAddress } from "./web.ts";

describe("isPublicAddress", () => {
  it.each(["8.8.8.8", "151.101.1.1", "2a00:1450:4009:80b::200e"])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.10",
    "169.254.169.254",
    "100.100.1.1",
    "0.0.0.0",
    "::1",
    "fd7a:115c:a1e0::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "not an ip",
  ])("blocks %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("checkUrl", () => {
  it("accepts public https URLs only", () => {
    expect(checkUrl("https://www.odeon.co.uk/media/a.pdf")?.hostname).toBe("www.odeon.co.uk");
    expect(checkUrl("http://www.odeon.co.uk/")).toBeNull();
    expect(checkUrl("https://user:pw@example.com/")).toBeNull();
    expect(checkUrl("https://example.com:8443/")).toBeNull();
    expect(checkUrl("https://127.0.0.1/")).toBeNull();
    expect(checkUrl("https://[::1]/")).toBeNull();
    expect(checkUrl("file:///etc/passwd")).toBeNull();
    expect(checkUrl("not a url")).toBeNull();
  });
});

describe("fetchPublicPage", () => {
  it("never connects to a host that resolves to a private address", async () => {
    await expect(fetchPublicPage("https://localhost/", AbortSignal.timeout(5000))).rejects.toThrow(
      /not public/,
    );
  });
  it("refuses a URL that is not public https without a request", async () => {
    const page = await fetchPublicPage("http://example.com/", AbortSignal.timeout(5000));
    expect(page.status).toBe(0);
  });
});

describe("htmlToText", () => {
  it("keeps link targets, drops scripts, and decodes entities", () => {
    const text = htmlToText(
      `<script>alert(1)</script><p>Nutrition &amp; allergens</p><a href="/media/n.pdf">Download</a><div>What&#x27;s on</div>`,
      "https://www.cineworld.co.uk/static/page",
    );
    expect(text).toContain("Nutrition & allergens");
    expect(text).toContain("Download [https://www.cineworld.co.uk/media/n.pdf]");
    expect(text).toContain("What's on");
    expect(text).not.toContain("alert");
  });
});

describe("cachedFetcher", () => {
  it("fetches a successful page once a day and retries failures", async () => {
    let calls = 0;
    let status = 500;
    let now = 0;
    const fetcher = cachedFetcher(
      async (url) => {
        calls += 1;
        return { status, url, text: "x" };
      },
      () => now,
    );
    const signal = AbortSignal.timeout(1000);
    await fetcher("https://a.example/", signal);
    status = 200;
    await fetcher("https://a.example/", signal);
    await fetcher("https://a.example/", signal);
    expect(calls).toBe(2);
    now = 25 * 60 * 60_000;
    await fetcher("https://a.example/", signal);
    expect(calls).toBe(3);
  });
});
