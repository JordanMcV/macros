// Fixed-window counters in memory. One server process serves both listeners, so no shared store.
// Each entry expires at the end of its own window, and the map never holds more than maxKeys.
export class FixedWindowCounter {
  private readonly windows = new Map<string, { expiresAt: number; count: number }>();
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(now: () => number = Date.now, maxKeys = 10_000) {
    this.now = now;
    this.maxKeys = maxKeys;
  }

  get size() {
    return this.windows.size;
  }

  // Counts one hit. Returns the seconds to wait when the key is over its limit.
  hit(key: string, limit: number, windowMs: number): { ok: true } | { ok: false; retryAfter: number } {
    const time = this.now();
    const window = this.windows.get(key);
    if (window && window.expiresAt > time) {
      if (window.count >= limit)
        return { ok: false, retryAfter: Math.ceil((window.expiresAt - time) / 1000) };
      window.count++;
      return { ok: true };
    }
    this.windows.delete(key);
    if (this.windows.size >= this.maxKeys) this.evict(time);
    this.windows.set(key, { expiresAt: time + windowMs, count: 1 });
    return { ok: true };
  }

  // Expired entries go first; if the map is still full, the oldest insertion goes.
  private evict(time: number) {
    for (const [key, window] of this.windows) if (window.expiresAt <= time) this.windows.delete(key);
    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}
