import { log } from "./log.ts";

interface Closable {
  close(callback: () => void): unknown;
  closeAllConnections?(): void;
}

export interface ShutdownOptions {
  servers: Closable[];
  pool: { end(): Promise<void> };
  // Open connections are closed after this; the process exits regardless after hardMs.
  graceMs?: number;
  hardMs?: number;
  exit?: (code: number) => void;
}

// Idempotent across signals. Stops accepting, drains, closes stragglers after the grace period, ends
// the pool, and exits. A checked-out client can make pool.end() wait forever, so a hard deadline
// covers the whole sequence.
export function createShutdown({
  servers,
  pool,
  graceMs = 10_000,
  hardMs = 15_000,
  exit = process.exit,
}: ShutdownOptions) {
  let started = false;
  return async (signal: string) => {
    if (started) return;
    started = true;
    log.info("[Server] Shutting down", { signal });
    const hard = setTimeout(() => {
      log.error("[Server] Shutdown deadline passed, exiting", { hard_ms: hardMs });
      exit(1);
    }, hardMs);
    hard.unref?.();
    const grace = setTimeout(() => {
      log.warn("[Server] Closing open connections after the grace period", { grace_ms: graceMs });
      for (const server of servers) server.closeAllConnections?.();
    }, graceMs);
    grace.unref?.();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    clearTimeout(grace);
    await pool.end();
    clearTimeout(hard);
    exit(0);
  };
}
