import type { AuditEvent } from "../api/contract.ts";

const nameOf = (party: AuditEvent["actor"]) => party?.name ?? "Someone";

// One line per audit event, as in the admin design: "[Admin name] connected ChatGPT".
export function describeEvent(event: AuditEvent) {
  const actor = event.actor ? nameOf(event.actor) : event.user ? nameOf(event.user) : "The host";
  const subject = nameOf(event.user);
  const client = event.meta.clientName ?? "an app";
  switch (event.kind) {
    case "user.signed_in":
      return `${actor} signed in`;
    case "invite.created":
      return `${actor} created an invite for ${event.meta.inviteeName ?? "a new user"}`;
    case "invite.redeemed":
      return `${subject} redeemed an invite`;
    case "passkey.added":
      return `${actor} added a passkey`;
    case "passkey.removed":
      return `${actor} removed a passkey`;
    case "device_link.created":
      return `${actor} created a device link`;
    case "device_link.redeemed":
      return `${subject} added a device`;
    case "recovery.created":
      return `${actor} created a recovery link for ${subject}${event.meta.reason ? ` (${event.meta.reason})` : ""}`;
    case "recovery.redeemed":
      return `${subject} reset their access`;
    case "oauth.connected":
      return `${actor} connected ${client}`;
    case "oauth.revoked":
      return `${actor} disconnected ${client}`;
    case "data.exported":
      return `${actor} exported their data`;
    default:
      return `${actor}: ${event.kind}`;
  }
}
