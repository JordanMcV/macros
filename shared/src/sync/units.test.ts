import { describe, expect, it } from "vitest";
import {
  addGap,
  advanceCursor,
  closeGaps,
  type Gap,
  selectHead,
  type UnitState,
  type UnitStatus,
} from "./units.ts";

const now = new Date("2026-10-28T12:00:00Z");
const later = new Date("2026-10-28T13:00:00Z");
const earlier = new Date("2026-10-28T11:00:00Z");

function unit(seq: number, status: UnitStatus, next_allowed_at: Date | null = null): UnitState {
  return { seq, status, next_allowed_at };
}

describe("selectHead", () => {
  it("is idle when every unit is terminal", () => {
    expect(selectHead([unit(1, "applied"), unit(2, "skipped")], now)).toEqual({ action: "idle" });
    expect(selectHead([], now)).toEqual({ action: "idle" });
  });

  it("runs the lowest pending seq after terminal units, in any input order", () => {
    expect(
      selectHead([unit(4, "pending"), unit(2, "skipped"), unit(3, "pending"), unit(1, "applied")], now),
    ).toEqual({
      action: "run",
      seq: 3,
      reset_from_running: false,
    });
  });

  it("resets an abandoned running head and runs it", () => {
    expect(selectHead([unit(1, "applied"), unit(2, "running"), unit(3, "pending")], now)).toEqual({
      action: "run",
      seq: 2,
      reset_from_running: true,
    });
  });

  it("waits on a quarantined head and never looks past it", () => {
    expect(selectHead([unit(1, "quarantined"), unit(2, "pending")], now)).toEqual({
      action: "wait",
      seq: 1,
      reason: "quarantined",
    });
  });

  it("waits on a head that is still backing off and never looks past it", () => {
    expect(selectHead([unit(1, "pending", later), unit(2, "pending")], now)).toEqual({
      action: "wait",
      seq: 1,
      reason: "backoff",
      until: later,
    });
  });

  it("resets a running head even when its backoff is in the future", () => {
    expect(selectHead([unit(1, "running", later)], now)).toEqual({
      action: "run",
      seq: 1,
      reset_from_running: true,
    });
  });

  it("runs a head whose backoff has passed", () => {
    expect(selectHead([unit(1, "pending", earlier)], now)).toMatchObject({ action: "run", seq: 1 });
    expect(selectHead([unit(1, "pending", now)], now)).toMatchObject({ action: "run", seq: 1 });
  });
});

describe("advanceCursor", () => {
  const at = (seq: number, status: UnitStatus) => ({ seq, status, cursor: `c${seq}` });
  const start = { seq: 0, cursor: "c0" };

  it("moves across contiguous terminal units", () => {
    expect(advanceCursor([at(1, "applied"), at(2, "skipped"), at(3, "applied")], start)).toEqual({
      seq: 3,
      cursor: "c3",
    });
  });

  it("stops at the first unit that is not terminal", () => {
    expect(advanceCursor([at(1, "applied"), at(2, "quarantined"), at(3, "applied")], start)).toEqual({
      seq: 1,
      cursor: "c1",
    });
    expect(advanceCursor([at(1, "running"), at(2, "applied")], start)).toEqual(start);
  });

  it("stops at a missing seq", () => {
    expect(advanceCursor([at(1, "applied"), at(3, "applied")], start)).toEqual({ seq: 1, cursor: "c1" });
  });

  it("requires the first unit to be the one after the current position", () => {
    expect(advanceCursor([at(3, "applied")], { seq: 1, cursor: "c1" })).toEqual({ seq: 1, cursor: "c1" });
    expect(advanceCursor([at(2, "applied"), at(3, "applied")], { seq: 1, cursor: "c1" })).toEqual({
      seq: 3,
      cursor: "c3",
    });
  });

  it("ignores units the cursor already covers", () => {
    expect(
      advanceCursor([at(1, "applied"), at(2, "applied"), at(3, "applied")], { seq: 2, cursor: "c2" }),
    ).toEqual({
      seq: 3,
      cursor: "c3",
    });
  });

  it("ignores input order", () => {
    expect(advanceCursor([at(3, "applied"), at(1, "applied"), at(2, "applied")], start)).toEqual({
      seq: 3,
      cursor: "c3",
    });
  });

  it("keeps the current position with no units", () => {
    expect(advanceCursor([], { seq: 9, cursor: "c9" })).toEqual({ seq: 9, cursor: "c9" });
  });
});

describe("gaps", () => {
  const gap: Gap = { from: new Date("2026-10-20T00:00:00Z"), to: new Date("2026-10-21T00:00:00Z") };

  it("records a skipped unit's range once", () => {
    const once = addGap([], gap);
    expect(once).toEqual([gap]);
    expect(addGap(once, { ...gap })).toEqual([gap]);
  });

  it("rejects a range that ends before it starts", () => {
    expect(() => addGap([], { from: gap.to, to: gap.from })).toThrow(RangeError);
  });

  it("closes a gap only when the snapshot is after its end", () => {
    expect(closeGaps([gap], new Date("2026-10-21T00:00:01Z"))).toEqual({ open: [], closed: [gap] });
    expect(closeGaps([gap], gap.to)).toEqual({ open: [gap], closed: [] });
    expect(closeGaps([gap], new Date("2026-10-20T12:00:00Z"))).toEqual({ open: [gap], closed: [] });
  });

  it("closes only the gaps the snapshot covers", () => {
    const newer: Gap = { from: new Date("2026-10-25T00:00:00Z"), to: new Date("2026-10-26T00:00:00Z") };
    expect(closeGaps([gap, newer], new Date("2026-10-23T00:00:00Z"))).toEqual({
      open: [newer],
      closed: [gap],
    });
  });
});
