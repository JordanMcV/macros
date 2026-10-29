import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLoop } from "./loop.ts";

describe("startLoop", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs a tick at once, then one interval after each tick ends", async () => {
    const tick = vi.fn(async () => {});
    const loop = startLoop({ tick, onError: () => {}, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);
    await loop.stop();
  });

  it("never overlaps ticks, however long one takes", async () => {
    let active = 0;
    let most = 0;
    const tick = vi.fn(async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      active -= 1;
    });
    const loop = startLoop({ tick, onError: () => {}, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(most).toBe(1);
    expect(tick.mock.calls.length).toBeLessThanOrEqual(4);
    const stopped = loop.stop();
    await vi.advanceTimersByTimeAsync(5000);
    await stopped;
  });

  it("reports a failing tick and keeps going", async () => {
    const onError = vi.fn();
    const tick = vi.fn(async () => {
      throw new Error("boom");
    });
    const loop = startLoop({ tick, onError, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(onError).toHaveBeenCalledTimes(3);
    await loop.stop();
  });

  it("stops after the current tick and schedules no more", async () => {
    let release = () => {};
    const tick = vi.fn(
      (stopping: AbortSignal) =>
        new Promise<void>((resolve) => {
          release = resolve;
          expect(stopping.aborted).toBe(false);
        }),
    );
    const loop = startLoop({ tick, onError: () => {}, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("passes the stop signal to the running tick", async () => {
    let seen: AbortSignal | undefined;
    const loop = startLoop({
      tick: async (stopping) => {
        seen = stopping;
      },
      onError: () => {},
    });
    await vi.advanceTimersByTimeAsync(0);
    await loop.stop();
    expect(seen?.aborted).toBe(true);
  });
});
