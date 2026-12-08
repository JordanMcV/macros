import type { Db } from "./db/client.ts";
import { auditEvents } from "./db/schema.ts";

type Executor = Pick<Db, "insert">;

export type AuditKind =
  | "oauth.grant_created"
  | "oauth.grant_revoked"
  | "account.bootstrapped"
  | "account.invite_issued"
  | "account.invite_redeemed"
  | "account.device_link_issued"
  | "account.device_link_redeemed"
  | "account.recovery_issued"
  | "account.recovered"
  | "account.passkey_removed"
  | "account.step_up"
  | "account.disabled"
  | "account.enabled"
  | "account.health_token_created"
  | "account.health_token_revoked"
  | "account.app_link_code_issued"
  | "account.app_token_created"
  | "account.app_token_revoked"
  | "health.claim_cleared"
  | "auth.sign_in";

// Pass the transaction when the event belongs to a change, so both commit or neither does.
export async function audit(
  executor: Executor,
  event: { kind: AuditKind; userId?: string | null; actorId?: string | null; meta?: Record<string, unknown> },
) {
  await executor.insert(auditEvents).values({
    kind: event.kind,
    userId: event.userId ?? null,
    actorId: event.actorId ?? null,
    meta: event.meta ?? {},
  });
}
