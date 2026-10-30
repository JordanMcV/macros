import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { describeError, log } from "../log.ts";
import { httpFailure, SyncFailure } from "./failures.ts";

export interface DownloadLimits {
  // Until the response headers arrive.
  connectMs: number;
  // The longest wait for the next chunk of the body.
  idleMs: number;
  // The whole download, verification included.
  totalMs: number;
  maxBytes: number;
}

// Delta files were 20 to 80 MB in October 2026.
export const DELTA_DOWNLOAD_LIMITS: DownloadLimits = {
  connectMs: 15_000,
  idleMs: 30_000,
  totalMs: 20 * 60_000,
  maxBytes: 512 * 1024 * 1024,
};

export interface DownloadDeps {
  fetch: typeof fetch;
  tempDir: string;
  userAgent: string;
}

export interface DownloadRequest {
  url: string;
  // Names the temp file; a fresh attempt id keeps two attempts apart.
  name: string;
  signal: AbortSignal;
  limits: DownloadLimits;
  expectedSize?: number | null;
  gzip?: boolean;
  // Verification stops a file that decompresses past this, as a permanent parse failure.
  maxDecompressedBytes?: number;
  // Redirects are followed only to https hosts that equal or end in one of these, for example
  // "hf.co" for Hugging Face's CDN. Without the list, any redirect fails the download.
  redirectHosts?: readonly string[];
}

export interface Downloaded {
  path: string;
  bytes: number;
  remove(): Promise<void>;
}

const PARTIAL = ".part";
const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Downloads to an attempt-specific temp file, then verifies the size against Content-Length and the
// expected size, and reads the whole gzip stream once, before anything reads the records (SDD 11.4).
// Every timeout aborts the request through one controller that also follows `signal`, so a lost
// connection or a stopping worker ends the download. There is no resume: a failure removes the file.
export async function downloadToTemp(deps: DownloadDeps, request: DownloadRequest): Promise<Downloaded> {
  await mkdir(deps.tempDir, { recursive: true });
  const path = join(deps.tempDir, `${request.name.replace(/[^\w.-]/g, "_")}.${randomUUID()}${PARTIAL}`);
  const controller = new AbortController();
  const timeout = (phase: string) => () =>
    controller.abort(new DOMException(`The download ${phase} timed out`, "TimeoutError"));
  const onAbort = () => controller.abort(request.signal.reason);
  request.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal.aborted) {
    onAbort();
  }
  const total = setTimeout(timeout("total time"), request.limits.totalMs);
  let idle: NodeJS.Timeout | undefined;
  const connect = setTimeout(timeout("connect"), request.limits.connectMs);
  try {
    const response = await fetchFollowing(deps.fetch, request, deps.userAgent, controller.signal);
    clearTimeout(connect);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw httpFailure(response);
    }
    const header = response.headers.get("content-length");
    const announced = header !== null && /^\d+$/.test(header) ? Number(header) : null;
    const expected = request.expectedSize ?? announced;
    if (
      (announced !== null && request.expectedSize != null && announced !== request.expectedSize) ||
      (expected !== null && expected > request.limits.maxBytes)
    ) {
      await response.body.cancel();
      throw new SyncFailure({ kind: "size_mismatch" });
    }

    let bytes = 0;
    idle = setTimeout(timeout("idle read"), request.limits.idleMs);
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        idle?.refresh();
        done(bytes > request.limits.maxBytes ? new SyncFailure({ kind: "size_mismatch" }) : null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      counter,
      createWriteStream(path, { flags: "wx" }),
      { signal: controller.signal },
    );
    clearTimeout(idle);
    if ((announced !== null && bytes !== announced) || (expected !== null && bytes !== expected)) {
      throw new SyncFailure({ kind: "size_mismatch" });
    }
    if (request.gzip) {
      await verifyGzip(path, controller.signal, request.maxDecompressedBytes ?? Number.POSITIVE_INFINITY);
    }
    return { path, bytes, remove: () => rm(path, { force: true }) };
  } catch (error) {
    await rm(path, { force: true });
    throw controller.signal.aborted && !(error instanceof SyncFailure) ? controller.signal.reason : error;
  } finally {
    clearTimeout(connect);
    clearTimeout(total);
    clearTimeout(idle);
    request.signal.removeEventListener("abort", onAbort);
  }
}

async function fetchFollowing(
  fetch: typeof globalThis.fetch,
  request: DownloadRequest,
  userAgent: string,
  signal: AbortSignal,
): Promise<Response> {
  let url = request.url;
  for (let hops = 0; ; hops += 1) {
    const response = await fetch(url, {
      headers: { "User-Agent": userAgent, "Accept-Encoding": "identity" },
      redirect: request.redirectHosts ? "manual" : "error",
      signal,
    });
    const location = response.headers.get("location");
    if (!request.redirectHosts || !REDIRECTS.has(response.status) || location === null) {
      return response;
    }
    await response.body?.cancel();
    const next = new URL(location, url);
    const host = next.hostname.toLowerCase();
    const allowed = request.redirectHosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
    if (next.protocol !== "https:" || !allowed || hops >= MAX_REDIRECTS) {
      throw httpFailure(response);
    }
    url = next.href;
  }
}

async function verifyGzip(path: string, signal: AbortSignal, cap: number): Promise<void> {
  let decompressed = 0;
  try {
    await pipeline(
      createReadStream(path),
      createGunzip(),
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          decompressed += chunk.length;
          done(decompressed > cap ? new SyncFailure({ kind: "parse_failure" }) : null);
        },
      }),
      { signal },
    );
  } catch (error) {
    if (signal.aborted || error instanceof SyncFailure) {
      throw error;
    }
    throw new SyncFailure({ kind: "bad_gzip" });
  }
}

// Partial files left by a crash or a failed removal: downloads, and the seed's local database and spill
// directory. Only this process writes the directory, and it runs one unit at a time, so this runs at
// start-up and before each seed attempt.
export async function removePartials(tempDir: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(tempDir);
  } catch {
    return 0;
  }
  const partials = names.filter((name) => /\.part(\.|$)/.test(name));
  for (const name of partials) {
    await rm(join(tempDir, name), { recursive: true, force: true }).catch((error: unknown) =>
      log.warn("[Sync] Could not remove a partial download", { name, ...describeError(error) }),
    );
  }
  return partials.length;
}
