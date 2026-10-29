import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { checkSize, failureFromError, httpFailure, isConnectionLoss, SyncFailure } from "./failures.ts";

const caught = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
};

describe("failureFromError", () => {
  it("keeps a failure the adapter named", () => {
    expect(failureFromError(new SyncFailure({ kind: "bad_gzip" }))).toEqual({ kind: "bad_gzip" });
  });

  it("reads timeouts and aborts", () => {
    expect(failureFromError(new DOMException("timed out", "TimeoutError"))).toEqual({ kind: "timeout" });
    expect(failureFromError(new DOMException("aborted", "AbortError"))).toEqual({ kind: "timeout" });
  });

  it("follows the cause chain", () => {
    // Network is also the fallback, so only a wrapped non-network error shows the chain is followed.
    const gzip = caught(() => gunzipSync(Buffer.from("not gzip")));
    expect(
      failureFromError(new Error("unit failed", { cause: new Error("read failed", { cause: gzip }) })),
    ).toEqual({
      kind: "bad_gzip",
    });
    expect(
      failureFromError(new TypeError("fetch failed", { cause: new DOMException("slow", "TimeoutError") })),
    ).toEqual({
      kind: "timeout",
    });
  });

  it("recognises a corrupt gzip stream", () => {
    expect(failureFromError(caught(() => gunzipSync(Buffer.from("not gzip"))))).toEqual({ kind: "bad_gzip" });
  });

  it("treats a whole-file JSON syntax error as a parse failure", () => {
    expect(failureFromError(caught(() => JSON.parse("{")))).toEqual({ kind: "parse_failure" });
  });

  it("treats anything else as transient", () => {
    expect(failureFromError(new Error("odd"))).toEqual({ kind: "network" });
    expect(failureFromError("string")).toEqual({ kind: "network" });
  });
});

describe("httpFailure and checkSize", () => {
  it("carries the status and Retry-After", () => {
    const response = new Response(null, { status: 429, headers: { "retry-after": "120" } });
    expect(httpFailure(response).failure).toEqual({ kind: "http", status: 429, retry_after: "120" });
    expect(httpFailure(new Response(null, { status: 404 })).failure).toEqual({
      kind: "http",
      status: 404,
      retry_after: null,
    });
  });

  it("refuses a size that differs from the stated one", () => {
    expect(() => checkSize(100, 100)).not.toThrow();
    expect(() => checkSize(null, 5)).not.toThrow();
    expect((caught(() => checkSize(100, 99)) as SyncFailure).failure).toEqual({ kind: "size_mismatch" });
  });
});

describe("isConnectionLoss", () => {
  it("recognises a terminated or broken session through Drizzle's wrapping", () => {
    const terminated = Object.assign(new Error("terminating connection due to administrator command"), {
      code: "57P01",
    });
    expect(isConnectionLoss(new Error("Failed query", { cause: terminated }))).toBe(true);
    expect(isConnectionLoss(Object.assign(new Error("broken"), { code: "08006" }))).toBe(true);
    expect(isConnectionLoss(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isConnectionLoss(new Error("Client was closed and is not queryable"))).toBe(true);
  });

  it("does not treat query errors as a lost session", () => {
    expect(isConnectionLoss(Object.assign(new Error("timeout"), { code: "57014" }))).toBe(false);
    expect(isConnectionLoss(Object.assign(new Error("unique"), { code: "23505" }))).toBe(false);
    expect(isConnectionLoss(new Error("odd"))).toBe(false);
  });

  it("lets the SQLSTATE decide, and matches driver messages only exactly", () => {
    const dataError = Object.assign(new Error("Food is not queryable"), { code: "23514" });
    expect(isConnectionLoss(new Error("Failed query", { cause: dataError }))).toBe(false);
    expect(isConnectionLoss(Object.assign(new Error("Connection terminated"), { code: "23514" }))).toBe(
      false,
    );
    expect(isConnectionLoss(new Error("Food is not queryable"))).toBe(false);
    expect(isConnectionLoss(new Error("Connection terminated by the food API"))).toBe(false);
  });
});
