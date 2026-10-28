// The app's own /api endpoints, as the server on m1/foundation implements them (server/src). JSON
// fields are snake_case, except in audit events, which are raw table rows. Every POST under /api
// takes application/json. Errors use { error: "<code>" }. Timestamps are ISO 8601 strings.
//
// Every route that needs a session answers 401 unauthenticated when there is none, when the user is
// suspended, or when the session predates a recovery or a suspension (the auth epoch).

export type Role = "admin" | "member";
export type IsoDateTime = string;

// --- Consent (server/src/accounts/consent.ts) ---

// GET /api/consent?<oauth_query>. Answers only for the session that authorize sent here, while the
// request is open and correctly signed. 400 invalid_request otherwise.
export interface ConsentRequest {
  user: { name: string };
  client: { id: string; name: string | null };
  redirect_uri: string;
  scopes: string[];
  // The company behind an allowlisted client, for example "Anthropic". Null for other hosts.
  provider: string | null;
}

// --- Link redemption: bootstrap, invite, device link, recovery (server/src/accounts/registration.ts) ---

export type LinkKind = "bootstrap" | "invite" | "device" | "recovery";

// POST /api/links/start { code }. Consumes nothing. 404 invalid_link.
export interface LinkStartResponse {
  token: string;
  kind: LinkKind;
  // The invitee name for an invite, the account name for a device or recovery link.
  name: string;
  // The admin who issued the link. Null for a device link and for host recovery.
  issuer_name: string | null;
  expires_at: IsoDateTime;
}

// POST /api/links/options { token } -> { options, token }. 400 invalid_token.
export interface LinkOptionsResponse {
  token: string;
  options: PublicKeyCredentialCreationOptionsJSON;
}

// POST /api/links/verify { token, response } -> { ok, kind }.
// 400 invalid_token or verification_failed. 409 invalid_link, credential_exists, or bootstrap_closed.
export interface LinkVerifyResponse {
  ok: true;
  kind: LinkKind;
}

// --- Account (server/src/accounts/account.ts, step-up.ts, export.ts) ---

// GET /api/account
export interface Account {
  user_id: string;
  display_name: string;
  role: Role;
  time_zone: string;
}

export interface Passkey {
  id: string;
  // The provider from the AAGUID, for example "iCloud Keychain". Null when unknown.
  name: string | null;
  created_at: IsoDateTime;
  device_type: string;
  aaguid: string | null;
  // Not tracked yet: the server sends null.
  last_used_at?: IsoDateTime | null;
}

// GET /api/account/passkeys
export interface PasskeyList {
  passkeys: Passkey[];
}

export interface Grant {
  id: string;
  client_id: string;
  client_name: string | null;
  scopes: string[];
  created_at: IsoDateTime;
  // Not tracked yet: the server sends null.
  last_used_at?: IsoDateTime | null;
}

// GET /api/account/grants. Active grants only, newest first.
export interface GrantList {
  grants: Grant[];
}

// Step-up (SDD 9.1). POST /api/account/step-up { action, target? } -> { options }. 400
// invalid_request. The server stores a single-use challenge bound to the user, the session, and
// "<action>:<target>" for 2 minutes. The protected request carries the assertion itself as step_up,
// and the server consumes the challenge in the same transaction as the action. Protected requests
// answer 403 step_up_required without an assertion and 403 step_up_failed when it does not verify.
export type StepUpAction = "device_link.create" | "passkey.remove" | "grant.revoke" | "export";

export interface StepUpOptionsResponse {
  options: PublicKeyCredentialRequestOptionsJSON;
}

// POST /api/account/device-links { step_up } -> 201 IssuedLink, URL <origin>/link#code=<code>.
export interface IssuedLink {
  url: string;
  expires_at: IsoDateTime;
}

// POST /api/account/passkeys/:id/remove { step_up } -> { removed: true }.
// Target: the passkey id. 404 not_found. 409 last_passkey.

// POST /api/account/grants/:id/revoke { step_up } -> { revoked: true }.
// Target: the grant id. 404 not_found.

// POST /api/account/export { format, step_up } -> the file, with Content-Disposition: attachment;
// filename="macros-export-<date>.<format>". Action "export", no target. 400 invalid_request for
// another format.
export type ExportFormat = "json" | "csv";

// --- Admin (server/src/accounts/admin.ts; admin listener only, admin role, else 403 forbidden) ---

export interface AdminUser {
  user_id: string;
  display_name: string;
  role: Role;
  disabled_at: IsoDateTime | null;
  created_at: IsoDateTime;
  passkeys: number;
  // Active grants.
  connected_apps: number;
  // From the audit trail. Null when the user never signed in.
  last_sign_in_at: IsoDateTime | null;
  // True while an unused, unexpired recovery link exists for the user.
  recovery_pending: boolean;
}

// GET /api/admin/users
export interface AdminUserList {
  users: AdminUser[];
}

// POST /api/admin/invites { name } -> 201 IssuedLink. 400 invalid_request.
// POST /api/admin/users/:id/recovery-links { reason } -> 201 IssuedLink. The reason has 3 to 500
// characters, or 400 invalid_request. 404 not_found.
// POST /api/admin/users/:id/disable {} -> { disabled: true }. 409 cannot_disable_self. 404 not_found.
// POST /api/admin/users/:id/enable {} -> { enabled: true }. 404 not_found.

export type InviteStatus = "open" | "used" | "expired";

export interface AdminInvite {
  id: string;
  name: string;
  // Null when the issuer's profile is gone.
  issuer_name: string | null;
  created_at: IsoDateTime;
  expires_at: IsoDateTime;
  status: InviteStatus;
}

// GET /api/admin/invites. The last 30 days, newest first.
export interface AdminInviteList {
  invites: AdminInvite[];
}

// The kinds in server/src/audit.ts.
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
  | "auth.sign_in";

// A raw audit_events row, so its keys are camelCase.
export interface AuditEvent {
  id: string;
  userId: string | null;
  actorId: string | null;
  // Unknown kinds render as their raw value, so the server can add kinds first.
  kind: AuditKind | (string & {});
  meta: Record<string, unknown>;
  at: IsoDateTime;
}

// GET /api/admin/audit?limit=<1..200>&before=<cursor>. Newest first. next_before is the cursor for
// the next page, or null on the last one. 400 invalid_request for a malformed cursor.
export interface AuditPage {
  events: AuditEvent[];
  next_before: string | null;
}
