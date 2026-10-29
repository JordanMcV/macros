import { describe, expect, it } from "vitest";
import { BREAKER_OPEN_MS, MAX_UNIT_ATTEMPTS, sourceAfterAttempt, unitAfterFailure } from "./outcome.ts";

const now = new Date("2026-10-28T12:00:00Z");

describe("unitAfterFailure", () => {
  it("backs off a transient failure and counts the attempt", () => {
    expect(unitAfterFailure({ attempts: 0, failure: { kind: "timeout" }, now, random: 0.5 })).toEqual({
      status: "pending",
      attempts: 1,
      next_allowed_at: new Date(now.getTime() + 30_000),
      last_error: "Timed out",
    });
  });

  it("passes Retry-After to the backoff", () => {
    const result = unitAfterFailure({
      attempts: 0,
      failure: { kind: "http", status: 429, retry_after: "900" },
      now,
      random: 0,
    });
    expect(result).toMatchObject({ status: "pending", next_allowed_at: new Date(now.getTime() + 900_000) });
  });

  it("quarantines a permanent failure at once", () => {
    expect(unitAfterFailure({ attempts: 0, failure: { kind: "bad_gzip" }, now, random: 0 })).toEqual({
      status: "quarantined",
      attempts: 1,
      next_allowed_at: null,
      last_error: "The file is not valid gzip",
      alert: true,
    });
  });

  it("quarantines a unit whose reject rate is over 5 %", () => {
    expect(
      unitAfterFailure({
        attempts: 2,
        failure: { kind: "reject_rate", read: 1000, rejected: 51 },
        now,
        random: 0,
      }),
    ).toMatchObject({ status: "quarantined", attempts: 3 });
  });

  it("quarantines on the 8th failed attempt", () => {
    const seventh = unitAfterFailure({
      attempts: MAX_UNIT_ATTEMPTS - 2,
      failure: { kind: "network" },
      now,
      random: 0,
    });
    const eighth = unitAfterFailure({
      attempts: MAX_UNIT_ATTEMPTS - 1,
      failure: { kind: "network" },
      now,
      random: 0,
    });
    expect(seventh).toMatchObject({ status: "pending", attempts: 7 });
    expect(eighth).toMatchObject({ status: "quarantined", attempts: 8, alert: true });
  });
});

describe("sourceAfterAttempt", () => {
  const closed = { consecutive_failures: 0, next_allowed_at: null };

  it("counts failures below the threshold without opening", () => {
    expect(sourceAfterAttempt({ breaker: closed, succeeded: false, now })).toEqual({
      consecutive_failures: 1,
      next_allowed_at: null,
      alert: false,
    });
  });

  it("opens for 6 hours with one alert on the 3rd failure in a row", () => {
    expect(
      sourceAfterAttempt({
        breaker: { consecutive_failures: 2, next_allowed_at: null },
        succeeded: false,
        now,
      }),
    ).toEqual({
      consecutive_failures: 3,
      next_allowed_at: new Date(now.getTime() + BREAKER_OPEN_MS),
      alert: true,
    });
  });

  it("stays open without a new alert when the probe fails", () => {
    const later = new Date(now.getTime() + BREAKER_OPEN_MS);
    expect(
      sourceAfterAttempt({
        breaker: { consecutive_failures: 3, next_allowed_at: later },
        succeeded: false,
        now: later,
      }),
    ).toEqual({
      consecutive_failures: 4,
      next_allowed_at: new Date(later.getTime() + BREAKER_OPEN_MS),
      alert: false,
    });
  });

  it("closes on success", () => {
    expect(
      sourceAfterAttempt({
        breaker: { consecutive_failures: 5, next_allowed_at: now },
        succeeded: true,
        now,
      }),
    ).toEqual({ consecutive_failures: 0, next_allowed_at: null, alert: false });
  });
});
