import { describe, expect, it } from "vitest";
import { classifyFailure, type Failure, rejectRateExceeded } from "./failures.ts";

describe("classifyFailure", () => {
  it.each<Failure>([
    { kind: "network" },
    { kind: "timeout" },
    { kind: "size_mismatch" },
    { kind: "disk_space", free_bytes: 1, needed_bytes: 2 },
    { kind: "http", status: 429 },
    { kind: "http", status: 500 },
    { kind: "http", status: 503 },
    { kind: "http", status: 599 },
  ])("treats %j as transient", (failure) => {
    expect(classifyFailure(failure).class).toBe("transient");
  });

  it.each<Failure>([
    { kind: "http", status: 400 },
    { kind: "http", status: 403 },
    { kind: "http", status: 404 },
    { kind: "http", status: 410 },
    { kind: "http", status: 304 },
    { kind: "bad_gzip" },
    { kind: "parse_failure" },
    { kind: "reject_rate", read: 100, rejected: 6 },
  ])("treats %j as permanent", (failure) => {
    expect(classifyFailure(failure).class).toBe("permanent");
  });

  it("quarantines a snapshot that failed its checks, naming the problems", () => {
    expect(
      classifyFailure({ kind: "seed_check", problems: ["12 rows, outside 150000 to 600000", "x"] }),
    ).toEqual({
      class: "permanent",
      reason: "The snapshot failed its checks: 12 rows, outside 150000 to 600000; x",
    });
  });

  it("carries Retry-After from a 429 or 5xx", () => {
    expect(classifyFailure({ kind: "http", status: 429, retry_after: "120" })).toEqual({
      class: "transient",
      retry_after: "120",
    });
    expect(classifyFailure({ kind: "http", status: 503 })).toEqual({ class: "transient", retry_after: null });
  });

  it("gives a reason for a permanent failure", () => {
    expect(classifyFailure({ kind: "http", status: 404 })).toEqual({
      class: "permanent",
      reason: "HTTP 404",
    });
    expect(classifyFailure({ kind: "reject_rate", read: 200, rejected: 11 })).toEqual({
      class: "permanent",
      reason: "11 of 200 records were rejected",
    });
    expect(classifyFailure({ kind: "reject_rate", read: 100, rejected: 26, nameless: 20 })).toEqual({
      class: "permanent",
      reason:
        "26 of 100 records were rejected (20 without a name, limit 25 %; 6 for other reasons, limit 5 %)",
    });
  });
});

describe("rejectRateExceeded", () => {
  it.each([
    [100, 5, false],
    [100, 6, true],
    [20, 1, false],
    [20, 2, true],
    [0, 0, false],
    [1000, 0, false],
  ])("read %d, rejected %d -> %s", (read, rejected, expected) => {
    expect(rejectRateExceeded(read, rejected)).toBe(expected);
  });

  it.each([
    // The first OFF seed: 17,811 without a name and 751 other rejects.
    [277_883, 18_562, 17_811, false],
    [100, 25, 25, false],
    [100, 26, 26, true],
    [100, 30, 25, false],
    [100, 31, 25, true],
  ])("read %d, rejected %d of which %d have no name -> %s", (read, rejected, nameless, expected) => {
    expect(rejectRateExceeded(read, rejected, nameless)).toBe(expected);
  });
});
