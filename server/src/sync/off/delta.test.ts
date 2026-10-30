import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { failureFromError } from "../failures.ts";
import type { SyncUnit } from "../store.ts";
import { type OffAdapterDeps, offAdapter } from "./delta.ts";

const FILE = "openfoodfacts_products_100_200.json.gz";
const unit = { unitId: FILE, url: `https://static.example/delta/${FILE}`, size: null } as SyncUnit;
const record = (code: string, padding = 0) =>
  JSON.stringify({ code, product_name: "x", countries_tags: ["en:ireland"], filler: "a".repeat(padding) });

async function setup(body: () => BodyInit, overrides: Partial<OffAdapterDeps> = {}) {
  const tempDir = await mkdtemp(join(tmpdir(), "macros-delta-read-"));
  const fetch = vi.fn(async () => new Response(body()));
  const adapter = offAdapter({
    fetch,
    userAgent: "macros/test (ops@example.test)",
    tempDir,
    now: () => new Date("2026-10-30T12:00:00Z"),
    seed: { read: () => [] as never },
    indexUrl: "https://static.example/delta/index.txt",
    baseUrl: "https://static.example/delta/",
    ...overrides,
  });
  return { adapter, tempDir };
}

describe("reading a delta file", () => {
  it("stops with the attempt's reason in the middle of a file, and leaves nothing behind", async () => {
    const lines = Array.from({ length: 4_000 }, (_, index) => record(String(index), 1_000)).join("\n");
    const { adapter, tempDir } = await setup(() => new Uint8Array(gzipSync(lines)));
    const attempt = new AbortController();
    const stop = new Error("connection lost");
    const read = async () => {
      let seen = 0;
      for await (const _raw of adapter.read(unit, attempt.signal, {} as never)) {
        seen += 1;
        if (seen === 10) {
          attempt.abort(stop);
        }
      }
      return seen;
    };
    await expect(read()).rejects.toBe(stop);
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("rejects a record longer than the cap and goes on with the next", async () => {
    const lines = [record("1"), record("2", 2_000), record("3")].join("\n");
    const { adapter } = await setup(() => new Uint8Array(gzipSync(lines)), { maxRecordBytes: 1_000 });
    const raws = [];
    for await (const raw of adapter.read(unit, new AbortController().signal, {} as never)) {
      raws.push(raw);
    }
    expect(raws.map((raw) => ("unparsed" in raw ? `unparsed:${raw.unparsed.length}` : raw.code))).toEqual([
      "1",
      "unparsed:500",
      "3",
    ]);
    expect(adapter.normalise(raws[1] ?? { unparsed: "" })).toMatchObject({
      kind: "rejection",
      reason: "unparseable_record",
      detail: "The line is longer than 1000 bytes",
    });
  });

  it("keeps the sample of a bad or oversized line well formed at the cut", async () => {
    const emoji = "\u{1F600}";
    const malformed = `${"a".repeat(499)}${emoji}not json`;
    const oversized = `{"code":"9","x":"${"b".repeat(491)}${emoji.repeat(400)}"}`;
    const { adapter } = await setup(() => new Uint8Array(gzipSync([malformed, oversized].join("\n"))), {
      maxRecordBytes: 1_000,
    });
    const samples: string[] = [];
    for await (const raw of adapter.read(unit, new AbortController().signal, {} as never)) {
      samples.push("unparsed" in raw ? raw.unparsed : "");
    }
    expect(samples).toHaveLength(2);
    for (const sample of samples) {
      expect(sample.isWellFormed()).toBe(true);
      expect([...sample].length).toBeLessThanOrEqual(500);
    }
  });

  it("reports each record's line size for the batch byte budget", async () => {
    const lines = [record("1"), record("2", 3_000)];
    const { adapter } = await setup(() => new Uint8Array(gzipSync(lines.join("\n"))));
    const sizes: number[] = [];
    for await (const raw of adapter.read(unit, new AbortController().signal, {} as never)) {
      sizes.push(adapter.rawBytes?.(raw) ?? -1);
    }
    expect(sizes).toEqual(lines.map((line) => Buffer.byteLength(line)));
  });

  it("fails for good when a file decompresses past the cap", async () => {
    const lines = Array.from({ length: 200 }, (_, index) => record(String(index), 100)).join("\n");
    const { adapter, tempDir } = await setup(() => new Uint8Array(gzipSync(lines)), {
      maxDecompressedBytes: 5_000,
    });
    const error = await (async () => {
      for await (const _raw of adapter.read(unit, new AbortController().signal, {} as never)) {
        // reading
      }
    })().catch((caught: unknown) => caught);
    expect(failureFromError(error)).toEqual({ kind: "parse_failure" });
    expect(await readdir(tempDir)).toEqual([]);
  });
});

describe("reading the delta index", () => {
  it("stops reading an index past its byte cap instead of buffering it", async () => {
    let sent = 0;
    // An index that never ends.
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 64 * 1024;
          controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
        },
      });
    const { adapter } = await setup(endless);
    const error = await adapter.plan("100", new AbortController().signal).catch((caught: unknown) => caught);
    expect(failureFromError(error)).toEqual({ kind: "size_mismatch" });
    expect(sent).toBeLessThan(2 * 1024 * 1024);
  });
});
