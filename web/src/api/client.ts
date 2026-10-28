import type {
  Account,
  AdminInviteList,
  AdminUserList,
  AuditPage,
  ConsentRequest,
  ExportFormat,
  GrantList,
  IssuedLink,
  LinkOptionsResponse,
  LinkStartResponse,
  LinkVerifyResponse,
  PasskeyList,
  StepUpAction,
  StepUpOptionsResponse,
} from "./contract.ts";
import { request, send } from "./http.ts";

// Better Auth endpoints (server/src/auth/auth.ts, basePath "/").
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

  startLink: (code: string) => request<LinkStartResponse>("POST", "/api/links/start", { code }),
  linkOptions: (token: string) => request<LinkOptionsResponse>("POST", "/api/links/options", { token }),
  verifyLink: (token: string, response: RegistrationResponseJSON) =>
    request<LinkVerifyResponse>("POST", "/api/links/verify", { token, response }),

  account: () => request<Account>("GET", "/api/account"),
  passkeys: () => request<PasskeyList>("GET", "/api/account/passkeys"),
  grants: () => request<GrantList>("GET", "/api/account/grants"),
  stepUpOptions: (action: StepUpAction, target?: string) =>
    request<StepUpOptionsResponse>("POST", "/api/account/step-up", target ? { action, target } : { action }),
  createDeviceLink: (stepUp: AuthenticationResponseJSON) =>
    request<IssuedLink>("POST", "/api/account/device-links", { step_up: stepUp }),
  removePasskey: (id: string, stepUp: AuthenticationResponseJSON) =>
    request<{ removed: true }>("POST", `/api/account/passkeys/${enc(id)}/remove`, { step_up: stepUp }),
  revokeGrant: (id: string, stepUp: AuthenticationResponseJSON) =>
    request<{ revoked: true }>("POST", `/api/account/grants/${enc(id)}/revoke`, { step_up: stepUp }),
  exportData: async (format: ExportFormat, stepUp: AuthenticationResponseJSON) => {
    const response = await send("POST", "/api/account/export", { format, step_up: stepUp });
    const disposition = response.headers.get("content-disposition") ?? "";
    const filename = /filename="?([^";]+)"?/.exec(disposition)?.[1];
    return { blob: await response.blob(), filename };
  },

  adminUsers: () => request<AdminUserList>("GET", "/api/admin/users"),
  adminInvites: () => request<AdminInviteList>("GET", "/api/admin/invites"),
  createInvite: (name: string) => request<IssuedLink>("POST", "/api/admin/invites", { name }),
  createRecoveryLink: (userId: string, reason: string) =>
    request<IssuedLink>("POST", `/api/admin/users/${enc(userId)}/recovery-links`, { reason }),
  disableUser: (userId: string) =>
    request<{ disabled: true }>("POST", `/api/admin/users/${enc(userId)}/disable`, {}),
  enableUser: (userId: string) =>
    request<{ enabled: true }>("POST", `/api/admin/users/${enc(userId)}/enable`, {}),
  audit: (limit: number, before?: string) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (before) query.set("before", before);
    return request<AuditPage>("GET", `/api/admin/audit?${query}`);
  },
};
