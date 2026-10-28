import type {
  AddPasskeyOptionsResponse,
  AddPasskeyVerifyResponse,
  AdminInviteList,
  AdminUserList,
  AuditPage,
  ConnectedAppList,
  ConsentRequest,
  ExportFormat,
  IssuedLink,
  LinkKind,
  LinkOptionsResponse,
  LinkStartResponse,
  Me,
  PasskeyList,
  StepUpAction,
  StepUpOptionsResponse,
  StepUpVerifyResponse,
} from "./contract.ts";
import { request, send } from "./http.ts";

// Better Auth endpoints that exist today (server/src/auth/auth.ts, basePath "/").
export interface Session {
  session: { id: string; userId: string; expiresAt: string };
  user: { id: string; name: string };
}

// With an oauth_query, Better Auth answers with the URL that continues the authorization.
export interface SignInResult {
  url?: string;
  redirect?: boolean;
}

export interface ConsentDecision {
  url: string;
}

const enc = encodeURIComponent;

export const api = {
  getSession: () => request<Session | null>("GET", "/get-session"),
  signOut: () => request<unknown>("POST", "/sign-out", {}),
  signInOptions: () =>
    request<PublicKeyCredentialRequestOptionsJSON>("GET", "/passkey/generate-authenticate-options"),
  signIn: (response: AuthenticationResponseJSON, oauthQuery?: string) =>
    request<SignInResult>("POST", "/passkey/verify-authentication", {
      response,
      ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
    }),
  decideConsent: (accept: boolean, oauthQuery: string) =>
    request<ConsentDecision>("POST", "/oauth2/consent", { accept, oauth_query: oauthQuery }),

  consentRequest: (oauthQuery: string) => request<ConsentRequest>("GET", `/api/consent?${oauthQuery}`),

  startLink: (kind: LinkKind, code: string) =>
    request<LinkStartResponse>("POST", "/api/links/start", { kind, code }),
  linkOptions: (token: string) => request<LinkOptionsResponse>("POST", "/api/links/options", { token }),
  verifyLink: (token: string, response: RegistrationResponseJSON) =>
    request<{ ok: true }>("POST", "/api/links/verify", { token, response }),

  me: () => request<Me>("GET", "/api/account/me"),
  passkeys: () => request<PasskeyList>("GET", "/api/account/passkeys"),
  stepUpOptions: (action: StepUpAction, target?: string) =>
    request<StepUpOptionsResponse>("POST", "/api/account/step-up/options", { action, target }),
  stepUpVerify: (token: string, response: AuthenticationResponseJSON) =>
    request<StepUpVerifyResponse>("POST", "/api/account/step-up/verify", { token, response }),
  addPasskeyOptions: (stepUp: string) =>
    request<AddPasskeyOptionsResponse>("POST", "/api/account/passkeys/options", { stepUp }),
  addPasskeyVerify: (token: string, response: RegistrationResponseJSON) =>
    request<AddPasskeyVerifyResponse>("POST", "/api/account/passkeys/verify", { token, response }),
  removePasskey: (id: string, stepUp: string) =>
    request<void>("POST", `/api/account/passkeys/${enc(id)}/remove`, { stepUp }),
  createDeviceLink: (stepUp: string) => request<IssuedLink>("POST", "/api/account/device-links", { stepUp }),
  connectedApps: () => request<ConnectedAppList>("GET", "/api/account/connected-apps"),
  revokeApp: (grantId: string, stepUp: string) =>
    request<void>("POST", `/api/account/connected-apps/${enc(grantId)}/revoke`, { stepUp }),
  exportData: async (format: ExportFormat, stepUp: string) => {
    const response = await send("POST", "/api/account/export", { stepUp, format });
    const disposition = response.headers.get("content-disposition") ?? "";
    const filename = /filename="?([^";]+)"?/.exec(disposition)?.[1];
    return { blob: await response.blob(), filename };
  },

  adminUsers: () => request<AdminUserList>("GET", "/api/admin/users"),
  adminInvites: () => request<AdminInviteList>("GET", "/api/admin/invites"),
  createInvite: (name: string) => request<IssuedLink>("POST", "/api/admin/invites", { name }),
  createRecoveryLink: (userId: string, reason: string) =>
    request<IssuedLink>("POST", `/api/admin/users/${enc(userId)}/recovery-links`, { reason }),
  audit: (limit: number, before?: string) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (before) query.set("before", before);
    return request<AuditPage>("GET", `/api/admin/audit?${query}`);
  },
};
