import type { AuditEvent } from "../api/contract.ts";
import { clientLabel } from "./oauth.ts";

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

// One line per audit event, as in the admin design: "Jordan connected ChatGPT". The events carry
// user ids only, so the caller passes the names it knows from the users list.
export function describeEvent(event: AuditEvent, names: ReadonlyMap<string, string>) {
  const nameOf = (id: string | null) => (id ? (names.get(id) ?? "A removed user") : undefined);
  // Host commands (the macros CLI on the server) record via "host" and no actor.
  const actor =
    event.meta.via === "host" ? "The host" : (nameOf(event.actor_id) ?? nameOf(event.user_id) ?? "The host");
  const subject = nameOf(event.user_id) ?? "a user";
  const clientId = text(event.meta.client);
  const client = clientId ? clientLabel(clientId) : "an app";
  switch (event.kind) {
    case "auth.sign_in":
      return `${actor} signed in`;
    case "account.bootstrapped":
      return `${actor} set up macros`;
    case "account.invite_issued":
      return `${actor} created an invite`;
    case "account.invite_redeemed":
      return `${subject} redeemed an invite`;
    case "account.device_link_issued":
      return `${actor} created a device link`;
    case "account.device_link_redeemed":
      return `${subject} added a passkey`;
    case "account.recovery_issued": {
      const reason = text(event.meta.reason);
      return `${actor} created a recovery link for ${subject}${reason ? ` (${reason})` : ""}`;
    }
    case "account.recovered":
      return `${subject} reset their access`;
    case "account.passkey_removed":
      return `${actor} removed a passkey`;
    case "account.step_up":
      return `${actor} confirmed a change with a passkey`;
    case "account.disabled":
      return `${actor} disabled ${subject}`;
    case "account.enabled":
      return `${actor} enabled ${subject}`;
    case "oauth.grant_created":
      return `${actor} connected ${client}`;
    case "oauth.grant_revoked":
      return event.actor_id
        ? `${actor} disconnected ${client}`
        : `macros disconnected ${client} for ${subject}`;
    default:
      return `${actor}: ${event.kind}`;
  }
}
