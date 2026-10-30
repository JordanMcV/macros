import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DownloadLimits, downloadToTemp, removePartials } from "./download.ts";
import { failureFromError } from "./failures.ts";

const limits: DownloadLimits = { connectMs: 1_000, idleMs: 1_000, totalMs: 5_000, maxBytes: 1_000_000 };
const payload = gzipSync(Buffer.from('{"code":"1"}\n{"code":"2"}\n'));

// A body that sends the given chunks, waiting `gapMs` before each, and then ends or stalls.
function body(chunks: Buffer[], options: { gapMs?: number; stall?: boolean } = {}) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= chunks.length) {
        if (options.stall) {
          await new Promise(() => {});
        }
        controller.close();
        return;
      }
      if (options.gapMs) {
        await new Promise((resolve) => setTimeout(resolve, options.gapMs));
      }
      controller.enqueue(chunks[index] ?? Buffer.alloc(0));
      index += 1;
    },
  });
}

const respond = (stream: ReadableStream<Uint8Array> | null, init: ResponseInit = {}) =>
  vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(stream, init));

describe("downloadToTemp", () => {
  let tempDir: string;
  const files = async () => readdir(tempDir).catch(() => []);
  const run = (fetch: typeof globalThis.fetch, overrides: Record<string, unknown> = {}) =>
    downloadToTemp(
      { fetch, tempDir, userAgent: "macros/test (ops@example.test)" },
      {
        url: "https://static.example/data/delta/a.json.gz",
        name: "a.json.gz",
        signal: new AbortController().signal,
        limits,
        gzip: true,
        ...overrides,
      },
    );
  const failure = async (promise: Promise<unknown>) =>
    failureFromError(await promise.catch((error) => error));

  beforeEach(async () => {
    tempDir = join(await mkdtemp(join(tmpdir(), "macros-download-")), "sync");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes an attempt-specific file, verifies it, and removes it on request", async () => {
    const fetch = respond(body([payload.subarray(0, 10), payload.subarray(10)]), {
      headers: { "content-length": String(payload.length) },
    });
    const first = await run(fetch);
    expect(first.bytes).toBe(payload.length);
    expect(readFileSync(first.path)).toEqual(payload);
    const [, init] = fetch.mock.calls[0] ?? [];
    expect(init?.headers).toEqual({
      "User-Agent": "macros/test (ops@example.test)",
      "Accept-Encoding": "identity",
    });
    expect(init?.redirect).toBe("error");

    const second = await run(respond(body([payload])));
    expect(second.path).not.toBe(first.path);
    await first.remove();
    expect(existsSync(first.path)).toBe(false);
    expect(await files()).toHaveLength(1);
  });

  it("refuses a body shorter than its Content-Length, and removes the file", async () => {
    const fetch = respond(body([payload.subarray(0, 20)]), {
      headers: { "content-length": String(payload.length) },
    });
    expect(await failure(run(fetch))).toEqual({ kind: "size_mismatch" });
    expect(await files()).toEqual([]);
  });

  it("refuses a size other than the expected one, or above the limit", async () => {
    expect(await failure(run(respond(body([payload])), { expectedSize: payload.length + 1 }))).toEqual({
      kind: "size_mismatch",
    });
    const big = Buffer.alloc(2_000);
    expect(
      await failure(run(respond(body([big, big])), { gzip: false, limits: { ...limits, maxBytes: 3_000 } })),
    ).toEqual({ kind: "size_mismatch" });
    expect(await files()).toEqual([]);
  });

  it("refuses a corrupt or truncated gzip file", async () => {
    expect(await failure(run(respond(body([Buffer.from("not gzip at all")]))))).toEqual({ kind: "bad_gzip" });
    expect(await failure(run(respond(body([payload.subarray(0, payload.length - 6)]))))).toEqual({
      kind: "bad_gzip",
    });
    expect(await files()).toEqual([]);
  });

  it("stops verifying a file that decompresses past its cap", async () => {
    const bomb = gzipSync(Buffer.alloc(200_000));
    expect(await failure(run(respond(body([bomb])), { maxDecompressedBytes: 10_000 }))).toEqual({
      kind: "parse_failure",
    });
    expect(await files()).toEqual([]);
  });

  it("reports the HTTP status and Retry-After", async () => {
    const busy = respond(body([]), { status: 503, headers: { "retry-after": "120" } });
    expect(await failure(run(busy))).toEqual({ kind: "http", status: 503, retry_after: "120" });
    expect(await failure(run(respond(null, { status: 404 })))).toEqual({
      kind: "http",
      status: 404,
      retry_after: null,
    });
  });

  it("follows redirects only to the listed https hosts, and only a few", async () => {
    const redirect = (location: string, status = 302) =>
      new Response(null, { status, headers: { location } });
    // Like Node's fetch, `redirect: "error"` rejects a redirect instead of returning it.
    const chain = (...redirects: Response[]) => {
      const responses = [...redirects, new Response(new Uint8Array(payload))];
      return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const response = responses.shift() as Response;
        if (init?.redirect === "error" && response.headers.has("location")) {
          throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
        }
        return response;
      });
    };
    const hf = { redirectHosts: ["huggingface.co", "hf.co"] };

    const followed = chain(redirect("https://us.aws.cdn.hf.co/xet/1", 301), redirect("/xet/2", 307));
    const file = await run(followed, hf);
    expect(readFileSync(file.path)).toEqual(payload);
    expect(followed.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual([
      ["https://static.example/data/delta/a.json.gz", "manual"],
      ["https://us.aws.cdn.hf.co/xet/1", "manual"],
      ["https://us.aws.cdn.hf.co/xet/2", "manual"],
    ]);
    await file.remove();

    for (const location of ["https://evilhf.co/x", "http://cdn.hf.co/x", "https://hf.co.evil.example/x"]) {
      expect(await failure(run(chain(redirect(location)), hf))).toEqual({
        kind: "http",
        status: 302,
        retry_after: null,
      });
    }
    const tooMany = Array.from({ length: 4 }, () => redirect("https://cdn.hf.co/x"));
    expect(await failure(run(chain(...tooMany), hf))).toMatchObject({ kind: "http", status: 302 });
    // A 304 is not a redirect, whatever its headers say.
    expect(await failure(run(chain(redirect("https://cdn.hf.co/x", 304)), hf))).toEqual({
      kind: "http",
      status: 304,
      retry_after: null,
    });
    // The delta files allow no redirect at all.
    const delta = chain(redirect("https://cdn.hf.co/x"));
    expect(await failure(run(delta))).toEqual({ kind: "network" });
    expect(delta).toHaveBeenCalledTimes(1);
    expect(await files()).toEqual([]);
  });

  it("times out waiting for the response headers", async () => {
    const never = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const started = Date.now();
    expect(await failure(run(never, { limits: { ...limits, connectMs: 50 } }))).toEqual({ kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("times out when the body stalls, and when the whole download takes too long", async () => {
    const stalled = respond(body([payload.subarray(0, 10)], { stall: true }));
    expect(await failure(run(stalled, { limits: { ...limits, idleMs: 50 } }))).toEqual({ kind: "timeout" });
    const chunks = [...payload].map((byte) => Buffer.from([byte]));
    const trickle = respond(body(chunks, { gapMs: 20 }));
    expect(await failure(run(trickle, { limits: { ...limits, idleMs: 200, totalMs: 150 } }))).toEqual({
      kind: "timeout",
    });
    expect(await files()).toEqual([]);
  });

  it("stops with the attempt's own reason when its signal aborts", async () => {
    const attempt = new AbortController();
    const lost = new Error("connection lost");
    const stalled = respond(body([payload.subarray(0, 10)], { stall: true }));
    const pending = run(stalled, { signal: attempt.signal });
    setTimeout(() => attempt.abort(lost), 30);
    await expect(pending).rejects.toBe(lost);
    expect(await files()).toEqual([]);
  });
});

describe("removePartials", () => {
  it("removes partial downloads and leaves other files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "macros-partials-"));
    await writeFile(join(dir, "a.json.gz.1234.part"), "x");
    await writeFile(join(dir, "off-seed-abc.1234.duckdb.part.wal"), "x");
    await mkdir(join(dir, "off-seed-abc.1234.tmp.part"));
    await writeFile(join(dir, "off-seed-abc.1234.tmp.part", "spill"), "x");
    await writeFile(join(dir, "keep.txt"), "x");
    expect(await removePartials(dir)).toBe(3);
    expect(await readdir(dir)).toEqual(["keep.txt"]);
    expect(await removePartials(join(dir, "missing"))).toBe(0);
  });
});
