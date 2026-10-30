import {
  alertWebhookUrl,
  databaseUrl,
  describeError,
  log,
  pinnedConnection,
  runTick,
  type SourceAdapter,
  sourceRunner,
  webhookAlerter,
} from "@macros/server/sync";
import { startLoop } from "./loop.ts";

// The source adapters (OFF delta and seed, CoFID) arrive with plan steps 3.5 to 3.7. Until then the
// loop runs with no sources, so the lock, connection, and shutdown paths can be exercised.
const adapters: SourceAdapter<unknown>[] = [];

const url = databaseUrl.safeParse(process.env.DATABASE_URL);
if (!url.success) {
  log.error("[Sync] Invalid DATABASE_URL");
  process.exit(1);
}
const alertUrl = alertWebhookUrl.safeParse(process.env.ALERT_WEBHOOK_URL);
if (!alertUrl.success) {
  log.error("[Sync] Invalid ALERT_WEBHOOK_URL");
  process.exit(1);
}
if (!alertUrl.data) log.warn("[Sync] ALERT_WEBHOOK_URL is unset; alerts go to the log only");

const alerter = webhookAlerter({ url: alertUrl.data, fetch: globalThis.fetch });
const runners = adapters.map((adapter) =>
  sourceRunner(adapter, { now: () => new Date(), random: Math.random, alerter }),
);

const connect = pinnedConnection(url.data);
log.info("[Sync] Worker started", { sources: runners.map((runner) => runner.source) });
const loop = startLoop({
  tick: (stopping) => runTick({ connect, runners, stopping }),
  onError: (error) => log.error("[Sync] Tick failed", describeError(error)),
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    log.info("[Sync] Stopping after the current step", { signal });
    loop
      .stop()
      .then(() => {
        log.info("[Sync] Worker stopped", { signal });
        process.exit(0);
      })
      .catch((error: unknown) => {
        log.error("[Sync] Worker did not stop cleanly", describeError(error));
        process.exit(1);
      });
  });
}
