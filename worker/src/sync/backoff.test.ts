import { describe, expect, it } from "vitest";
import {
  BASE_DELAY_MS,
  MAX_DELAY_MS,
  MAX_RETRY_AFTER_MS,
  nextAllowedAt,
  parseRetryAfter,
} from "./backoff.ts";

const now = new Date("2026-10-28T12:00:00Z");

function delay(attempts: number, random: number, retry_after?: string | null): number {
  return nextAllowedAt({ now, attempts, random, retry_after }).getTime() - now.getTime();
}

describe("parseRetryAfter", () => {
  it("reads delay-seconds", () => {
    expect(parseRetryAfter("120", now)).toBe(120_000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
  });

  it("reads an HTTP date", () => {
    expect(parseRetryAfter("Wed, 28 Oct 2026 12:30:00 GMT", now)).toBe(30 * 60_000);
  });

  it("gives 0 for an HTTP date in the past", () => {
    expect(parseRetryAfter("Wed, 28 Oct 2026 11:00:00 GMT", now)).toBe(0);
  });

  it.each([
    null,
    undefined,
    "",
    "-5",
    "1.5",
    "soon",
    "2026-10-28T12:30:00Z",
    "Wed, 28 Oct 2026 12:30:00 UTC",
    "Wed, 31 Feb 2027 12:00:00 GMT",
    "Wed, 28 Oct 2026 24:00:00 GMT",
    "Wed, 28 Oct 2026 12:60:00 GMT",
  ])("ignores %j", (value) => {
    expect(parseRetryAfter(value, now)).toBeNull();
  });
});

describe("parseRetryAfter saturation", () => {
  it("saturates huge delay-seconds at 24 hours instead of discarding them", () => {
    expect(parseRetryAfter("9".repeat(30), now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter("9".repeat(400), now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter("86401", now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter("0000120", now)).toBe(120_000);
  });

  it("accepts a valid leap day", () => {
    expect(parseRetryAfter("Tue, 29 Feb 2028 12:00:00 GMT", now)).toBe(MAX_RETRY_AFTER_MS);
  });
});

describe("nextAllowedAt", () => {
  it("doubles the ceiling with each attempt, from 60 s", () => {
    const almostOne = 1 - Number.EPSILON;
    expect(delay(0, almostOne)).toBe(BASE_DELAY_MS - 1);
    expect(delay(1, almostOne)).toBe(2 * BASE_DELAY_MS - 1);
    expect(delay(3, almostOne)).toBe(8 * BASE_DELAY_MS - 1);
  });

  it("caps the ceiling at 6 hours", () => {
    expect(delay(9, 0.5)).toBe(MAX_DELAY_MS / 2);
    expect(delay(1000, 0.5)).toBe(MAX_DELAY_MS / 2);
  });

  it("applies full jitter in [0, ceiling)", () => {
    expect(delay(2, 0)).toBe(0);
    expect(delay(2, 0.25)).toBe(60_000);
  });

  it("uses Retry-After when it is longer than the jittered delay", () => {
    expect(delay(0, 0.5, "600")).toBe(600_000);
    expect(delay(0, 0.5, "Wed, 28 Oct 2026 13:00:00 GMT")).toBe(3_600_000);
  });

  it("caps Retry-After at 24 hours, even when the digits overflow", () => {
    expect(delay(0, 0.5, "9".repeat(400))).toBe(MAX_RETRY_AFTER_MS);
    expect(delay(0, 0.5, String(7 * 24 * 3600))).toBe(MAX_RETRY_AFTER_MS);
    expect(delay(0, 0.5, "Sat, 28 Nov 2026 12:00:00 GMT")).toBe(MAX_RETRY_AFTER_MS);
    expect(delay(0, 0.5, String(24 * 3600))).toBe(MAX_RETRY_AFTER_MS);
  });

  it("keeps the jittered delay when Retry-After is shorter", () => {
    expect(delay(5, 0.5, "10")).toBe(16 * BASE_DELAY_MS);
  });

  it("ignores an invalid Retry-After", () => {
    expect(delay(0, 0.5, "later")).toBe(30_000);
  });

  it.each([-0.1, 1, Number.NaN])("rejects random %d", (random) => {
    expect(() => nextAllowedAt({ now, attempts: 0, random })).toThrow(RangeError);
  });

  it("rejects negative or fractional attempts", () => {
    expect(() => nextAllowedAt({ now, attempts: -1, random: 0 })).toThrow(RangeError);
    expect(() => nextAllowedAt({ now, attempts: 1.5, random: 0 })).toThrow(RangeError);
  });
});
