import { describe, expect, it } from "vitest";
import { FixedWindowCounter } from "./rate.ts";

describe("FixedWindowCounter", () => {
  it("expires an entry at the end of its own window", () => {
    let now = 0;
    const counter = new FixedWindowCounter(() => now);
    expect(counter.hit("a", 1, 1000).ok).toBe(true);
    expect(counter.hit("a", 1, 1000)).toEqual({ ok: false, retryAfter: 1 });
    now = 1000;
    expect(counter.hit("a", 1, 1000).ok).toBe(true);
  });

  it("reports a key at its limit without counting a hit", () => {
    let now = 0;
    const counter = new FixedWindowCounter(() => now);
    expect(counter.blocked("a", 2)).toBeUndefined();
    counter.hit("a", 2, 1000);
    expect(counter.blocked("a", 2)).toBeUndefined();
    expect(counter.blocked("a", 2)).toBeUndefined();
    counter.hit("a", 2, 1000);
    now = 400;
    expect(counter.blocked("a", 2)).toBe(1);
    now = 1000;
    expect(counter.blocked("a", 2)).toBeUndefined();
  });

  it("never holds more than the cap, evicting expired entries first and then the oldest", () => {
    let now = 0;
    const counter = new FixedWindowCounter(() => now, 3);
    counter.hit("short", 1, 10);
    counter.hit("long-1", 1, 10_000);
    counter.hit("long-2", 1, 10_000);
    now = 20;
    counter.hit("new-1", 1, 10_000);
    expect(counter.size).toBe(3);
    expect(counter.hit("long-1", 1, 10_000).ok).toBe(false);
    counter.hit("new-2", 1, 10_000);
    expect(counter.size).toBe(3);
    expect(counter.hit("long-1", 1, 10_000).ok).toBe(true);
    for (let i = 0; i < 100; i++) counter.hit(`flood-${i}`, 1, 10_000);
    expect(counter.size).toBe(3);
  });
});
