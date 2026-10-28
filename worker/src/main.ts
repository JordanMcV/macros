// The sync loop arrives in M3. Until then the worker container stays up and idle, so compose,
// limits, and shutdown can be exercised.
const IDLE_LOG_MS = 60 * 60 * 1000;

const log = (message: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level: "info", message, ...extra }));

log("[Worker] Started", { mode: "idle" });
const timer = setInterval(() => log("[Worker] Idle"), IDLE_LOG_MS);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    log("[Worker] Stopped", { signal });
    process.exit(0);
  });
}
