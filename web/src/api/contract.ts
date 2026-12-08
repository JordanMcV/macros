// The app's own /api endpoints, as the server on m1/foundation implements them (server/src). JSON
// fields are snake_case. Every POST under /api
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

// --- Link redemption: invite, device link, recovery (server/src/accounts/registration.ts) ---

export type LinkKind = "invite" | "device" | "recovery";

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
// 400 invalid_token or verification_failed. 409 invalid_link or credential_exists.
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
export type StepUpAction =
  | "device_link.create"
  | "passkey.remove"
  | "grant.revoke"
  | "export"
  | "app_link.create"
  | "app_token.revoke";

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

// --- iPhone app (server/src/api/app.ts) ---

// POST /api/app/link-codes { challenge, state, step_up } -> 201. Action "app_link.create", no
// target. The redirect is macros-app://link?code=<code>&state=<state>. 409 app_token_limit when
// the user has 3 linked iPhones. 400 invalid_request for a bad challenge or state.
export interface AppLinkCode {
  redirect: string;
}

export interface AppToken {
  id: string;
  device_name: string;
  created_at: IsoDateTime;
  last_used_at: IsoDateTime | null;
}

// GET /api/account/app-tokens. Live tokens, oldest first.
export interface AppTokenList {
  app_tokens: AppToken[];
}

// POST /api/account/app-tokens/:id/revoke { step_up } -> { revoked: true }.
// Target: the token id. 404 not_found.
