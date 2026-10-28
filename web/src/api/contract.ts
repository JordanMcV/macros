// The app's own /api endpoints, as the SPA uses them. JSON fields are snake_case, as on the server.
// Every POST under /api takes application/json. Errors use { error: "<code>" }. Timestamps are
// ISO 8601 strings.
//
// "Server" marks an endpoint that m1/foundation implements; the shapes match server/src. "Missing"
// marks an endpoint or a field that the server does not have yet. The SPA treats missing fields as
// optional, so it works against the server as it is today.

export type Role = "admin" | "member";
export type IsoDateTime = string;

// --- Consent ---

// Missing. GET /api/consent?<oauth_query>
// Verifies the signed query, and that it belongs to this session (plan step 1.11).
// 401 unauthenticated. 400 invalid_request when the signature, expiry, or session binding fails.
export interface ConsentRequest {
  user: { name: string };
  client: { id: string; name: string | null };
  redirect_uri: string;
  scopes: string[];
  // The company behind an allowlisted client, for example "Anthropic". The notice falls back to the
  // client's host without it.
  provider?: string | null;
}

// --- Link redemption: bootstrap, invite, device link, recovery (server/src/accounts/registration.ts) ---

export type LinkKind = "bootstrap" | "invite" | "device" | "recovery";

// Server. POST /api/links/start { code }. Consumes nothing. 404 invalid_link.
export interface LinkStartResponse {
  token: string;
  kind: LinkKind;
  // The invitee name for an invite, the account name for a device or recovery link.
  name: string;
  // Missing: the admin who issued the link. Null for a device link and for host recovery.
  issuer_name?: string | null;
  // Missing: when the link expires.
  expires_at?: IsoDateTime;
}

// Server. POST /api/links/options { token } -> { options, token }. 400 invalid_token.
export interface LinkOptionsResponse {
  token: string;
  options: PublicKeyCredentialCreationOptionsJSON;
}

// Server. POST /api/links/verify { token, response } -> { ok, kind }.
// 400 invalid_token or verification_failed. 409 invalid_link, credential_exists, or bootstrap_closed.
export interface LinkVerifyResponse {
  ok: true;
  kind: LinkKind;
}

// --- Account (server/src/accounts/account.ts and step-up.ts) ---

// Server. GET /api/account. 401 unauthenticated.
export interface Account {
  user_id: string;
  display_name: string;
  role: Role;
  // Missing: the user's time zone, shown in the account header.
  time_zone?: string;
}

export interface Passkey {
  id: string;
  // Missing: the server should fill this from the AAGUID, for example "iCloud Keychain".
  name: string | null;
  created_at: IsoDateTime;
  device_type: string;
  aaguid: string | null;
  // Missing.
  last_used_at?: IsoDateTime | null;
}

// Server. GET /api/account/passkeys
export interface PasskeyList {
  passkeys: Passkey[];
}

export interface Grant {
  id: string;
  client_id: string;
  client_name: string | null;
  scopes: string[];
  created_at: IsoDateTime;
  // Missing.
  last_used_at?: IsoDateTime | null;
}

// Server. GET /api/account/grants. Active grants only, newest first.
export interface GrantList {
  grants: Grant[];
}

// Server. Step-up (SDD 9.1). POST /api/account/step-up { action, target? } -> { options }.
// The server stores a single-use challenge bound to the user, the session, and "<action>:<target>"
// for 2 minutes. The protected request then carries the assertion itself as step_up, and the server
// consumes the challenge in the same transaction as the action. Protected requests answer
// 403 step_up_required without an assertion and 403 step_up_failed when it does not verify.
export type StepUpAction = "device_link.create" | "passkey.remove" | "grant.revoke" | "export";

export interface StepUpOptionsResponse {
  options: PublicKeyCredentialRequestOptionsJSON;
}

// Server. POST /api/account/device-links { step_up } -> 201 IssuedLink, URL <origin>/link#code=<code>.
export interface IssuedLink {
  url: string;
  expires_at: IsoDateTime;
}

// Server. POST /api/account/passkeys/:id/remove { step_up } -> { removed: true }.
// Target: the passkey id. 404 not_found. 409 last_passkey.

// Server. POST /api/account/grants/:id/revoke { step_up } -> { revoked: true }.
// Target: the grant id. 404 not_found.

// Missing. POST /api/account/export { format, step_up } -> the file, with Content-Disposition:
// attachment. Action "export", no target.
export type ExportFormat = "json" | "csv";

// --- Admin (server/src/accounts/admin.ts; admin listener only, admin role) ---

export interface AdminUser {
  user_id: string;
  display_name: string;
  role: Role;
  disabled_at: IsoDateTime | null;
  created_at: IsoDateTime;
  passkeys: number;
  // Missing: active grants.
  connected_apps?: number;
  // Missing.
  last_sign_in_at?: IsoDateTime | null;
  // Missing: true while an unused, unexpired recovery link exists for the user.
  recovery_pending?: boolean;
}

// Server. GET /api/admin/users
export interface AdminUserList {
  users: AdminUser[];
}

// Server. POST /api/admin/invites { name } -> 201 IssuedLink.
// Server. POST /api/admin/users/:id/recovery-links { reason } -> 201 IssuedLink. The reason has 3 to
// 500 characters, or 400 invalid_request. 404 not_found.
// Server. POST /api/admin/users/:id/disable {} -> { disabled: true }. 409 cannot_disable_self.
// Server. POST /api/admin/users/:id/enable {} -> { enabled: true }.

export type InviteStatus = "open" | "used" | "expired";

export interface AdminInvite {
  id: string;
  name: string;
  issuer_name: string | null;
  created_at: IsoDateTime;
  expires_at: IsoDateTime;
  status: InviteStatus;
}

// Missing. GET /api/admin/invites. Newest first, last 30 days.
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

export interface AuditEvent {
  id: string;
  user_id: string | null;
  actor_id: string | null;
  // Unknown kinds render as their raw value, so the server can add kinds first.
  kind: AuditKind | (string & {});
  meta: Record<string, unknown>;
  at: IsoDateTime;
}

// Server. GET /api/admin/audit?limit=<1..500>. Newest first.
// Missing: a before=<cursor> parameter and next_before in the response, for "Show older events".
export interface AuditPage {
  events: AuditEvent[];
  next_before?: string | null;
}
