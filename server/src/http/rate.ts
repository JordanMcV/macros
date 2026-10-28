// Fixed-window counters in memory. One server process serves both listeners, so no shared store.
export class FixedWindowCounter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private lastSweep: number;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.lastSweep = now();
  }

  // Counts one hit. Returns the seconds to wait when the key is over its limit.
  hit(key: string, limit: number, windowMs: number): { ok: true } | { ok: false; retryAfter: number } {
    const time = this.now();
    if (time - this.lastSweep > 60_000) {
      for (const [stale, window] of this.windows)
        if (time - window.start > 3_600_000) this.windows.delete(stale);
      this.lastSweep = time;
    }
    const window = this.windows.get(key);
    if (!window || time - window.start >= windowMs) {
      this.windows.set(key, { start: time, count: 1 });
      return { ok: true };
    }
    if (window.count >= limit)
      return { ok: false, retryAfter: Math.ceil((window.start + windowMs - time) / 1000) };
    window.count++;
    return { ok: true };
  }
}
