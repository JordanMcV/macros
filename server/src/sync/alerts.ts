import { describeError, log } from "../log.ts";

export type Alert =
  | { kind: "unit_quarantined"; source: string; unit_id: string; detail: string }
  | { kind: "breaker_open"; source: string; until: string; detail: string }
  | { kind: "source_stale"; source: string; newest_upstream_at: string | null }
  | {
      kind: "open_gap";
      source: string;
      unit_id: string;
      from: string | null;
      to: string | null;
      detail: string;
    };

// Alerts are at most once: each goes out after the state behind it is committed, and a crash or a
// failed delivery in between loses it without a retry. That state stays visible in
// `macros sync status` (quarantined units, the breaker, stale sources, open gaps), so a lost alert
// never hides a problem. There is deliberately no outbox.
export interface Alerter {
  send(alert: Alert): Promise<void>;
}

export const ALERT_DEADLINE_MS = 5_000;

export function alertText(alert: Alert): string {
  switch (alert.kind) {
    case "unit_quarantined":
      return `[macros] ${alert.source} unit ${alert.unit_id} is quarantined: ${alert.detail}. Later units wait; retry or skip it with the macros CLI.`;
    case "breaker_open":
      return `[macros] ${alert.source} failed 3 times in a row; paused until ${alert.until}. Last error: ${alert.detail}.`;
    case "open_gap":
      return `[macros] ${alert.source} has an open gap at unit ${alert.unit_id} (${alert.from ?? "no range"} to ${alert.to ?? "no range"}): ${alert.detail}. Only a re-seed closes it.`;
    case "source_stale":
      return `[macros] ${alert.source} has published nothing new for over 72 hours (newest: ${alert.newest_upstream_at ?? "unknown"}).`;
  }
}

// Logs each alert, then posts it to ALERT_WEBHOOK_URL as JSON ({ text, alert }) when one is set. An
// alert that cannot be delivered is logged and dropped: alerting never stops the sync. fetch is
// injected; nothing calls it in tests but a stub.
export function webhookAlerter(deps: {
  url: string | undefined;
  fetch: typeof fetch;
  deadlineMs?: number;
}): Alerter {
  return {
    async send(alert) {
      const logContext = { alert_kind: alert.kind, source: alert.source };
      log.warn("[Sync] Alert", { ...logContext, text: alertText(alert) });
      if (!deps.url) return;
      try {
        const response = await deps.fetch(deps.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: alertText(alert), alert }),
          signal: AbortSignal.timeout(deps.deadlineMs ?? ALERT_DEADLINE_MS),
          redirect: "error",
        });
        await response.body?.cancel();
        if (!response.ok) {
          log.error("[Sync] Alert webhook refused the alert", { ...logContext, status: response.status });
        }
      } catch (error) {
        log.error("[Sync] Alert webhook unreachable", { ...logContext, ...describeError(error) });
      }
    },
  };
}
