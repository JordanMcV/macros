import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  alertWebhookUrl,
  databaseUrl,
  describeError,
  duckdbSeedReader,
  log,
  offAdapter,
  offUserAgentContact,
  pinnedConnection,
  removePartials,
  runTick,
  type SourceAdapter,
  sourceRunner,
  userAgent,
  webhookAlerter,
} from "@macros/server/sync";
import { startLoop } from "./loop.ts";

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
const contact = offUserAgentContact.safeParse(process.env.OFF_USER_AGENT_CONTACT);
if (!contact.success) {
  log.error("[Sync] Invalid OFF_USER_AGENT_CONTACT");
  process.exit(1);
}

// Downloads and the seed's local database. Leftovers from a crash are removed before the first tick.
const tempDir = process.env.SYNC_TEMP_DIR || join(tmpdir(), "macros-sync");
const removed = await removePartials(tempDir);
if (removed > 0) log.info("[Sync] Removed partial files from an earlier run", { files: removed });

// Open Food Facts asks every client to name a contact, so the OFF source runs only once it is set.
const adapters: SourceAdapter<unknown>[] = [];
if (contact.data) {
  adapters.push(
    offAdapter({
      fetch: globalThis.fetch,
      userAgent: userAgent(contact.data),
      tempDir,
      now: () => new Date(),
      seed: duckdbSeedReader({ tempDir, fetch: globalThis.fetch, userAgent: userAgent(contact.data) }),
    }) as SourceAdapter<unknown>,
  );
} else {
  log.warn("[Sync] OFF_USER_AGENT_CONTACT is unset; the Open Food Facts sync is off");
}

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
