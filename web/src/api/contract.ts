// Endpoints the SPA needs that the server does not have yet. The server implements these shapes;
// change them here and in the server together. Every POST takes application/json. Errors use
// { error: "<code>" } with the status given below. Timestamps are ISO 8601 strings.

export type Role = "admin" | "member";
export type IsoDateTime = string;

// --- Consent (public and admin listener) ---

// GET /api/consent?<oauth_query>
// Verifies the signed query, and that it belongs to this session (plan step 1.11).
// 401 no session. 400 invalid_request when the signature, expiry, or session binding fails.
export interface ConsentRequest {
  user: { name: string };
  client: { id: string; name: string | null };
  redirectUri: string;
  scopes: string[];
}

// --- Link redemption: invite, device link, recovery (SDD 9.1) ---

export type LinkKind = "invite" | "device" | "recovery";

// POST /api/links/start { kind, code }
// Checks the code. Consumes nothing. 404 invalid_link when the code is unknown, used, expired, or
// of another kind.
export interface LinkStartRequest {
  kind: LinkKind;
  code: string;
}
export interface LinkStartResponse {
  token: string;
  // The invitee name for an invite, or the account name for a device or recovery link.
  name: string;
  // The admin who issued it. Null for a device link and for host recovery.
  issuerName: string | null;
  expiresAt: IsoDateTime;
}

// POST /api/links/options { token } -> registration options, and a token bound to the challenge.
// 400 invalid_token.
export interface LinkOptionsResponse {
  token: string;
  options: PublicKeyCredentialCreationOptionsJSON;
}

// POST /api/links/verify { token, response } -> { ok: true }
// 400 invalid_token or verification_failed. 409 invalid_link (consumed meanwhile) or
// credential_exists.
export interface LinkVerifyRequest {
  token: string;
  response: RegistrationResponseJSON;
}

// --- Account (public and admin listener) ---

// GET /api/account/me. 401 without a session.
export interface Me {
  id: string;
  name: string;
  role: Role;
  timeZone: string;
}

export interface Passkey {
  id: string;
  // Provider name from the AAGUID, for example "iCloud Keychain". Null when unknown.
  name: string | null;
  createdAt: IsoDateTime;
  lastUsedAt: IsoDateTime | null;
}

// GET /api/account/passkeys
export interface PasskeyList {
  passkeys: Passkey[];
}

// Step-up (SDD 9.1): a fresh assertion with user verification, bound to the session, the action,
// and the target when there is one. The verify call returns a single-use grant that the action
// call consumes. Grants expire after 2 minutes.
export type StepUpAction =
  | "passkey.add"
  | "passkey.remove"
  | "device_link.create"
  | "grant.revoke"
  | "export";

// POST /api/account/step-up/options { action, target? } -> { token, options }
export interface StepUpOptionsRequest {
  action: StepUpAction;
  // Passkey id for passkey.remove, grant id for grant.revoke.
  target?: string;
}
export interface StepUpOptionsResponse {
  token: string;
  options: PublicKeyCredentialRequestOptionsJSON;
}

// POST /api/account/step-up/verify { token, response } -> { stepUp }
// 400 verification_failed when the assertion fails or the credential is not this user's.
export interface StepUpVerifyRequest {
  token: string;
  response: AuthenticationResponseJSON;
}
export interface StepUpVerifyResponse {
  stepUp: string;
}

// Every action below answers 403 step_up_required when the grant is missing, used, expired, or
// bound to another action or target.

// POST /api/account/passkeys/options { stepUp } -> { token, options }
// POST /api/account/passkeys/verify { token, response } -> { passkey }
export interface AddPasskeyOptionsResponse {
  token: string;
  options: PublicKeyCredentialCreationOptionsJSON;
}
export interface AddPasskeyVerifyResponse {
  passkey: Passkey;
}

// POST /api/account/passkeys/:id/remove { stepUp } -> 204. 409 last_passkey.

// POST /api/account/device-links { stepUp } -> { url, expiresAt }
// The URL carries the code in its fragment: <origin>/link#code=<code>.
export interface IssuedLink {
  url: string;
  expiresAt: IsoDateTime;
}

export interface ConnectedApp {
  grantId: string;
  clientId: string;
  // client_name from the cached CIMD document. Null when the document has none.
  name: string | null;
  scopes: string[];
  connectedAt: IsoDateTime;
  lastUsedAt: IsoDateTime | null;
}

// GET /api/account/connected-apps. Active grants only.
export interface ConnectedAppList {
  apps: ConnectedApp[];
}

// POST /api/account/connected-apps/:grantId/revoke { stepUp } -> 204

// POST /api/account/export { stepUp, format } -> the file, with Content-Disposition: attachment.
export type ExportFormat = "json" | "csv";

// --- Admin (admin listener only, admin role) ---

export type UserStatus = "active" | "disabled" | "recovery_pending";

export interface AdminUser {
  id: string;
  name: string;
  role: Role;
  passkeyCount: number;
  connectedAppCount: number;
  lastSignInAt: IsoDateTime | null;
  status: UserStatus;
}

// GET /api/admin/users
export interface AdminUserList {
  users: AdminUser[];
}

// POST /api/admin/invites { name } -> 201 IssuedLink, URL <origin>/invite#code=<code>.
export interface CreateInviteRequest {
  name: string;
}

export type InviteStatus = "open" | "used" | "expired";

export interface AdminInvite {
  id: string;
  name: string;
  issuerName: string | null;
  createdAt: IsoDateTime;
  expiresAt: IsoDateTime;
  status: InviteStatus;
}

// GET /api/admin/invites. Newest first, last 30 days.
export interface AdminInviteList {
  invites: AdminInvite[];
}

// POST /api/admin/users/:userId/recovery-links { reason } -> 201 IssuedLink,
// URL <origin>/recover#code=<code>. 400 invalid_request when the reason is empty.
export interface CreateRecoveryLinkRequest {
  reason: string;
}

export type AuditKind =
  | "user.signed_in"
  | "invite.created"
  | "invite.redeemed"
  | "passkey.added"
  | "passkey.removed"
  | "device_link.created"
  | "device_link.redeemed"
  | "recovery.created"
  | "recovery.redeemed"
  | "oauth.connected"
  | "oauth.revoked"
  | "data.exported";

export interface AuditEvent {
  id: string;
  at: IsoDateTime;
  // Unknown kinds render as their raw value, so the server can add kinds first.
  kind: AuditKind | (string & {});
  actor: { id: string; name: string } | null;
  user: { id: string; name: string } | null;
  // Display fields only, for example { clientName: "ChatGPT" } or { inviteeName: "Sam" }.
  meta: Record<string, string>;
}

// GET /api/admin/audit?limit=<1..200>&before=<cursor>. Newest first.
export interface AuditPage {
  events: AuditEvent[];
  nextBefore: string | null;
}
