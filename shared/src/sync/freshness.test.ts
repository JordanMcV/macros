import { describe, expect, it } from "vitest";
import { isStale, SEED_OVERLAP_MS, seedDeltaStart } from "./freshness.ts";

const now = new Date("2026-10-28T12:00:00Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

describe("isStale", () => {
  it("is fresh up to 72 hours", () => {
    expect(isStale(hoursAgo(1), now)).toBe(false);
    expect(isStale(hoursAgo(72), now)).toBe(false);
  });

  it("alerts beyond 72 hours", () => {
    expect(isStale(new Date(hoursAgo(72).getTime() - 1), now)).toBe(true);
  });

  it("alerts when no publication time is known", () => {
    expect(isStale(null, now)).toBe(true);
  });
});

describe("seedDeltaStart", () => {
  const exported = new Date("2026-10-20T03:00:00Z");

  it("starts the delta cursor 48 hours before the snapshot export", () => {
    expect(seedDeltaStart(exported, new Date("2026-10-14T00:00:00Z"))).toEqual({
      ok: true,
      value: new Date(exported.getTime() - SEED_OVERLAP_MS),
    });
  });

  it("accepts a snapshot exported exactly at the oldest delta", () => {
    expect(seedDeltaStart(exported, exported)).toMatchObject({ ok: true });
  });

  it("fails when the snapshot is older than the oldest delta", () => {
    expect(seedDeltaStart(exported, new Date("2026-10-20T03:00:01Z"))).toMatchObject({
      ok: false,
      error: { code: "snapshot_too_old" },
    });
  });

  it("fails when the delta index is empty", () => {
    expect(seedDeltaStart(exported, null)).toMatchObject({ ok: false, error: { code: "no_deltas" } });
  });
});
